import { describe, expect, it } from "vitest";
import { createDropboxFolder, createGoogleDriveFolder, GOOGLE_SYNC_FOLDER_NAME } from "@/lib/sync/dropbox-google-folders";

const tok = async () => "token";

function fakeDropbox() {
  const files = new Map<string, string>();
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const h = (init?.headers ?? {}) as Record<string, string>;
    if (url.endsWith("/list_folder")) {
      return Response.json({
        entries: [...files.keys()].map((p) => ({ ".tag": "file", name: p.slice(1), path_lower: p })),
        has_more: false,
        cursor: "c",
      });
    }
    if (url.endsWith("/download")) {
      const path = JSON.parse(h["Dropbox-API-Arg"]).path as string;
      if (!files.has(path)) return new Response("{}", { status: 409 });
      return new Response(files.get(path)!, { status: 200 });
    }
    if (url.endsWith("/upload")) {
      const arg = JSON.parse(h["Dropbox-API-Arg"]);
      files.set(arg.path, String(init?.body));
      return Response.json({ path_display: arg.path });
    }
    if (url.endsWith("/delete_v2")) {
      const path = JSON.parse(String(init?.body)).path as string;
      if (!files.has(path)) return new Response("{}", { status: 409 });
      files.delete(path);
      return Response.json({});
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  return { files, fetchImpl };
}

function fakeGoogle() {
  const folders = new Map<string, string>(); // id -> name
  const files = new Map<string, { name: string; parent: string; text: string }>();
  let n = 0;
  const id = () => `id${++n}`;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.origin + url.pathname === "https://www.googleapis.com/drive/v3/files" && method === "GET") {
      const q = url.searchParams.get("q") ?? "";
      if (q.includes("mimeType")) {
        const match = [...folders].filter(([, name]) => q.includes(`name='${name}'`));
        return Response.json({ files: match.map(([i, name]) => ({ id: i, name })) });
      }
      const parent = /'([^']+)' in parents/.exec(q)?.[1] ?? "";
      const nameMatch = /name='([^']*)'/.exec(q);
      const list = [...files]
        .filter(([, f]) => f.parent === parent && (!nameMatch || f.name === nameMatch[1]))
        .map(([i, f]) => ({ id: i, name: f.name }));
      return Response.json({ files: list });
    }
    if (url.pathname === "/drive/v3/files" && method === "POST") {
      const body = JSON.parse(String(init?.body));
      const i = id();
      folders.set(i, body.name);
      return Response.json({ id: i });
    }
    if (url.pathname.startsWith("/upload/drive/v3/files/") && method === "PATCH") {
      const fid = url.pathname.split("/").pop()!;
      const f = files.get(fid);
      if (!f) return new Response("", { status: 404 });
      f.text = String(init?.body);
      return new Response("{}", { status: 200 });
    }
    if (url.pathname === "/upload/drive/v3/files" && method === "POST") {
      const ct = (init?.headers as Record<string, string>)["Content-Type"];
      const boundary = /boundary=(.+)$/.exec(ct)![1];
      const parts = String(init?.body).split(`--${boundary}`).map((p) => p.trim()).filter((p) => p && p !== "--");
      const meta = JSON.parse(parts[0].split("\r\n\r\n")[1]);
      const text = parts[1].split("\r\n\r\n")[1];
      const i = id();
      files.set(i, { name: meta.name, parent: meta.parents[0], text });
      return Response.json({ id: i });
    }
    if (url.pathname.startsWith("/drive/v3/files/") && url.searchParams.get("alt") === "media") {
      const f = files.get(url.pathname.split("/").pop()!);
      return f ? new Response(f.text, { status: 200 }) : new Response("", { status: 404 });
    }
    if (url.pathname.startsWith("/drive/v3/files/") && method === "DELETE") {
      const fid = url.pathname.split("/").pop()!;
      if (!files.has(fid)) return new Response("", { status: 404 });
      files.delete(fid);
      return new Response(null, { status: 204 });
    }
    return new Response("unexpected " + method + " " + url, { status: 500 });
  }) as typeof fetch;
  return { folders, files, fetchImpl };
}

describe("Dropbox sync folder", () => {
  it("writes, reads, lists and deletes files", async () => {
    const dbx = fakeDropbox();
    const folder = createDropboxFolder(tok, dbx.fetchImpl);
    await folder.writeAtomic("outbox-d1-0000000001.enc", "one");
    await folder.writeAtomic("ack-x.enc", "two");
    expect(await folder.read("outbox-d1-0000000001.enc")).toBe("one");
    expect(await folder.list("outbox-")).toEqual(["outbox-d1-0000000001.enc"]);
    await folder.writeAtomic("outbox-d1-0000000001.enc", "replaced");
    expect(await folder.read("outbox-d1-0000000001.enc")).toBe("replaced");
    await folder.delete("ack-x.enc");
    expect(await folder.read("ack-x.enc")).toBeNull();
    await folder.delete("ack-x.enc"); // already gone is fine
  });

  it("returns null for a missing file", async () => {
    const folder = createDropboxFolder(tok, fakeDropbox().fetchImpl);
    expect(await folder.read("nope.enc")).toBeNull();
  });
});

describe("Google Drive sync folder", () => {
  it("creates its folder once and stores files inside it", async () => {
    const g = fakeGoogle();
    const folder = createGoogleDriveFolder(tok, g.fetchImpl);
    await folder.writeAtomic("outbox-g1-0000000001.enc", "one");
    await folder.writeAtomic("snapshot-1.enc", "snap");
    expect([...g.folders.values()]).toEqual([GOOGLE_SYNC_FOLDER_NAME]);
    expect(await folder.read("outbox-g1-0000000001.enc")).toBe("one");
    expect(await folder.list("outbox-")).toEqual(["outbox-g1-0000000001.enc"]);
  });

  it("replaces a file's content and deletes it", async () => {
    const g = fakeGoogle();
    const folder = createGoogleDriveFolder(tok, g.fetchImpl);
    await folder.writeAtomic("ack-a.enc", "v1");
    await folder.writeAtomic("ack-a.enc", "v2");
    expect(await folder.read("ack-a.enc")).toBe("v2");
    await folder.delete("ack-a.enc");
    expect(await folder.read("ack-a.enc")).toBeNull();
  });

  it("reuses an existing folder created earlier", async () => {
    const g = fakeGoogle();
    g.folders.set("existing", GOOGLE_SYNC_FOLDER_NAME);
    const folder = createGoogleDriveFolder(tok, g.fetchImpl);
    await folder.writeAtomic("x.enc", "1");
    expect(g.folders.size).toBe(1);
    expect([...g.files.values()][0].parent).toBe("existing");
  });
});
