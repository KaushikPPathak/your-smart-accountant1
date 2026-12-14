/** PDF for a closed-year report on the phone. Read-only report, same layout for each report. */
import type jsPDFType from "jspdf";
import { stampWatermarkIfUnlicensed } from "@/lib/license/pdf-watermark";
import { rupees } from "@/lib/phone-reports";
import { sharePdf } from "@/lib/share-pdf";

export interface ReportPdfOpts {
  company: string;
  title: string;
  fy: string;
  headers: string[];
  rows: (string | number)[][];
  /** Column indexes that hold paise and are shown as rupees. */
  amountColumns: number[];
  /** The note at the foot: for a closed year, that it is view-only. */
  footer: string;
  fileName: string;
}

export async function buildReportPdf(opts: ReportPdfOpts): Promise<ArrayBuffer> {
  const [{ default: jsPDF }, { default: autoTable }] = await Promise.all([import("jspdf"), import("jspdf-autotable")]);
  const doc: jsPDFType = new jsPDF({ orientation: "l", unit: "pt", format: "a4" });
  doc.setFontSize(14);
  doc.text(opts.company, 32, 40);
  doc.setFontSize(11);
  doc.text(`${opts.title} · FY ${opts.fy}`, 32, 58);
  const body = opts.rows.map((r) => r.map((c, i) => (opts.amountColumns.includes(i) && typeof c === "number" ? rupees(c) : String(c))));
  autoTable(doc, {
    head: [opts.headers],
    body,
    startY: 72,
    styles: { fontSize: 8 },
    headStyles: { fillColor: [60, 60, 60] },
    columnStyles: Object.fromEntries(opts.amountColumns.map((i) => [i, { halign: "right" }])),
  });
  const pageH = doc.internal.pageSize.getHeight();
  doc.setFontSize(8);
  doc.setTextColor(110);
  doc.text(opts.footer, 32, pageH - 24);
  doc.setTextColor(0);
  await stampWatermarkIfUnlicensed(doc);
  return doc.output("arraybuffer");
}

export async function shareReportPdf(opts: ReportPdfOpts): Promise<{ ok: boolean; error?: string }> {
  const bytes = await buildReportPdf(opts);
  return sharePdf({ company: opts.company, fileName: opts.fileName, bytes, title: `${opts.title} · FY ${opts.fy}` });
}
