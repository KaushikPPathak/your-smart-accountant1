// Sync folders on Dropbox and Google Drive, with the same interface as the
// OneDrive folder. Only ciphertext is written here.
//
// Dropbox: the app folder (the app's own folder inside the user's Dropbox).
// Google Drive: a folder named "Smart Accountant Sync", created by the app.
// The drive.file scope only shows files the app created, which is enough.

import { assertSafeName, isTempName, type CloudFolder, type TokenProvider } from "@/lib/sync/cloud-folder";

const DBX_API = "https://api.dropboxapi.com/2/files";
const DBX_CONTENT = "https://content.dropboxapi.com/2/files";
const GD_API = "https://www.googleapis.com/drive/v3/files";
const GD_UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
export const GOOGLE_SYNC_FOLDER_NAME = "Smart Accountant Sync";

export class FolderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FolderError";
  }
}

async function failOn(res: Response, what: string): Promise<void> {
  if (res.ok) return;
  const body = await res.text().catch(() => "");
  throw new FolderError(`${what} failed (${res.status}): ${body.slice(0, 200)}`);
}

// ---------- Dropbox ----------

export function createDropboxFolder(getToken: TokenProvider, fetchImpl: typeof fetch = fetch): CloudFolder {
  const auth = async (extra: Record<string, string> = {}) => ({
    Authorization: `Bearer ${await getToken()}`,
    ...extra,
  });
  const pathOf = (name: string) => `/${name}`;

  return {
    async list(prefix) {
      const names: string[] = [];
      let res = await fetchImpl(`${DBX_API}/list_folder`, {
        method: "POST",
        headers: await auth({ "Content-Type": "application/json" }),
        body: JSON.stringify({ path: "", recursive: false, limit: 2000 }),
      });
      await failOn(res, "Dropbox list");
      let page = (await res.json()) as { entries: { ".tag": string; name: string }[]; has_more: boolean; cursor: string };
      for (;;) {
        for (const e of page.entries) {
          if (e[".tag"] === "file" && e.name.startsWith(prefix) && !isTempName(e.name)) names.push(e.name);
        }
        if (!page.has_more) break;
        res = await fetchImpl(`${DBX_API}/list_folder/continue`, {
          method: "POST",
          headers: await auth({ "Content-Type": "application/json" }),
          body: JSON.stringify({ cursor: page.cursor }),
        });
        await failOn(res, "Dropbox list");
        page = (await res.json()) as typeof page;
      }
      return names.sort();
    },

    async read(name) {
      assertSafeName(name);
      const res = await fetchImpl(`${DBX_CONTENT}/download`, {
        method: "POST",
        headers: await auth({ "Dropbox-API-Arg": JSON.stringify({ path: pathOf(name) }) }),
      });
      if (res.status === 409) return null; // not found
      await failOn(res, "Dropbox read");
      return res.text();
    },

    async writeAtomic(name, text) {
      assertSafeName(name);
      // Dropbox replaces a file in one step ("overwrite"), so readers see the old
      // or the new version, never a partial one.
      const res = await fetchImpl(`${DBX_CONTENT}/upload`, {
        method: "POST",
        headers: await auth({
          "Content-Type": "application/octet-stream",
          "Dropbox-API-Arg": JSON.stringify({ path: pathOf(name), mode: "overwrite", autorename: false, mute: true }),
        }),
        body: text,
      });
      await failOn(res, "Dropbox write");
    },

    async delete(name) {
      assertSafeName(name);
      const res = await fetchImpl(`${DBX_API}/delete_v2`, {
        method: "POST",
        headers: await auth({ "Content-Type": "application/json" }),
        body: JSON.stringify({ path: pathOf(name) }),
      });
      if (res.status === 409) return; // already gone
      await failOn(res, "Dropbox delete");
    },
  };
}

// ---------- Google Drive ----------

export function createGoogleDriveFolder(getToken: TokenProvider, fetchImpl: typeof fetch = fetch): CloudFolder {
  const auth = async (extra: Record<string, string> = {}) => ({
    Authorization: `Bearer ${await getToken()}`,
    ...extra,
  });
  let folderId: string | null = null;
  const idByName = new Map<string, string>();

  const findFolder = async (): Promise<string> => {
    if (folderId) return folderId;
    const q = `name='${GOOGLE_SYNC_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
    const found = await fetchImpl(`${GD_API}?q=${encodeURIComponent(q)}&fields=files(id,name)`, { headers: await auth() });
    await failOn(found, "Google Drive folder lookup");
    const j = (await found.json()) as { files: { id: string }[] };
    if (j.files.length > 0) return (folderId = j.files[0].id);
    const created = await fetchImpl(GD_API, {
      method: "POST",
      headers: await auth({ "Content-Type": "application/json" }),
      body: JSON.stringify({ name: GOOGLE_SYNC_FOLDER_NAME, mimeType: "application/vnd.google-apps.folder" }),
    });
    await failOn(created, "Google Drive folder create");
    return (folderId = ((await created.json()) as { id: string }).id);
  };

  const idOf = async (name: string): Promise<string | null> => {
    const cached = idByName.get(name);
    if (cached) return cached;
    const parent = await findFolder();
    const q = `name='${name.replace(/'/g, "\\'")}' and '${parent}' in parents and trashed=false`;
    const res = await fetchImpl(`${GD_API}?q=${encodeURIComponent(q)}&fields=files(id,name)`, { headers: await auth() });
    await failOn(res, "Google Drive lookup");
    const files = ((await res.json()) as { files: { id: string }[] }).files;
    if (files.length === 0) return null;
    idByName.set(name, files[0].id);
    return files[0].id;
  };

  return {
    async list(prefix) {
      const parent = await findFolder();
      const names: string[] = [];
      let pageToken: string | undefined;
      do {
        const q = `'${parent}' in parents and trashed=false`;
        const url =
          `${GD_API}?q=${encodeURIComponent(q)}&fields=${encodeURIComponent("nextPageToken,files(id,name)")}&pageSize=1000` +
          (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");
        const res = await fetchImpl(url, { headers: await auth() });
        await failOn(res, "Google Drive list");
        const j = (await res.json()) as { files: { id: string; name: string }[]; nextPageToken?: string };
        for (const f of j.files) {
          idByName.set(f.name, f.id);
          if (f.name.startsWith(prefix) && !isTempName(f.name)) names.push(f.name);
        }
        pageToken = j.nextPageToken;
      } while (pageToken);
      return names.sort();
    },

    async read(name) {
      assertSafeName(name);
      const id = await idOf(name);
      if (!id) return null;
      const res = await fetchImpl(`${GD_API}/${id}?alt=media`, { headers: await auth() });
      if (res.status === 404) {
        idByName.delete(name);
        return null;
      }
      await failOn(res, "Google Drive read");
      return res.text();
    },

    async writeAtomic(name, text) {
      assertSafeName(name);
      const existing = await idOf(name);
      if (existing) {
        // Updating the content of an existing file is a single atomic call.
        const res = await fetchImpl(`${GD_UPLOAD}/${existing}?uploadType=media`, {
          method: "PATCH",
          headers: await auth({ "Content-Type": "text/plain" }),
          body: text,
        });
        await failOn(res, "Google Drive write");
        return;
      }
      const parent = await findFolder();
      const boundary = `sa${Math.random().toString(36).slice(2)}`;
      const body =
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
        JSON.stringify({ name, parents: [parent] }) +
        `\r\n--${boundary}\r\nContent-Type: text/plain\r\n\r\n${text}\r\n--${boundary}--`;
      const res = await fetchImpl(`${GD_UPLOAD}?uploadType=multipart&fields=id`, {
        method: "POST",
        headers: await auth({ "Content-Type": `multipart/related; boundary=${boundary}` }),
        body,
      });
      await failOn(res, "Google Drive write");
      idByName.set(name, ((await res.json()) as { id: string }).id);
    },

    async delete(name) {
      assertSafeName(name);
      const id = await idOf(name);
      if (!id) return;
      const res = await fetchImpl(`${GD_API}/${id}`, { method: "DELETE", headers: await auth() });
      idByName.delete(name);
      if (res.status === 404) return;
      await failOn(res, "Google Drive delete");
    },
  };
}
