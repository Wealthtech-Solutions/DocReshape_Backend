import path from "node:path";
import {
  AlignmentType, Document, ImageRun, Packer, PageOrientation, Paragraph, SectionType, Table, TableCell,
  TableLayoutType, TableRow, TextRun, WidthType, type ISectionOptions,
} from "docx";
import { getDocumentProxy } from "unpdf";
import { InvalidDocumentError, parseDocument } from "./conversionErrors";
import { createPdfOcr, openPdfForRaster, renderPdfPage } from "./pdfOcr";

type Pdf = Awaited<ReturnType<typeof getDocumentProxy>>;
type Page = Awaited<ReturnType<Pdf["getPage"]>>;

interface TextPiece {
  text: string;
  x: number;
  y: number;
  end: number;
  height: number;
  rtl: boolean;
}

interface TextRow {
  pieces: TextPiece[];
  y: number;
}

const maxWordPagePoints = 1580;
const pageBorder = 36;
const twips = (points: number) => Math.round(points * 20);

function pageSize(page: Page) {
  const { width, height } = page.getViewport({ scale: 1 });
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new InvalidDocumentError("This PDF contains a page with an invalid size.");
  }
  const ratio = Math.min(1, maxWordPagePoints / Math.max(width, height));
  return { width: width * ratio, height: height * ratio };
}

function section(page: Page, children: ISectionOptions["children"], margins: number): ISectionOptions {
  const { width, height } = pageSize(page);
  const landscape = width > height;
  // docx swaps width and height when the orientation is landscape.
  return {
    properties: {
      type: SectionType.NEXT_PAGE,
      page: {
        size: {
          width: twips(landscape ? height : width),
          height: twips(landscape ? width : height),
          orientation: landscape ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT,
        },
        margin: {
          top: margins, right: margins, bottom: margins, left: margins,
          header: 0, footer: 0, gutter: 0,
        },
      },
    },
    children,
  };
}

async function textRows(page: Page): Promise<TextRow[]> {
  const viewport = page.getViewport({ scale: 1 });
  const { items } = await parseDocument("PDF", () => page.getTextContent());
  const pieces: TextPiece[] = [];
  for (const item of items) {
    if (!("str" in item) || !item.str.trim()) continue;
    const [x, y] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
    pieces.push({
      text: item.str,
      x, y,
      end: x + item.width,
      height: Math.max(6, Math.min(72, item.height || 11)),
      rtl: item.dir === "rtl",
    });
  }

  return groupTextRows(pieces);
}

function groupTextRows(pieces: TextPiece[]) {
  const rows: TextRow[] = [];
  for (const piece of pieces.sort((a, b) => a.y - b.y || a.x - b.x)) {
    const last = rows[rows.length - 1];
    if (!last || piece.y - last.y > Math.min(4, piece.height * .28)) {
      rows.push({ y: piece.y, pieces: [piece] });
    } else {
      last.pieces.push(piece);
    }
  }
  for (const row of rows) row.pieces.sort((a, b) => a.x - b.x);
  return rows;
}

function rowCells(row: TextRow) {
  const cells: TextPiece[][] = [];
  for (const piece of row.pieces) {
    const previous = cells[cells.length - 1];
    const end = previous?.[previous.length - 1].end;
    // Repeated wide gaps can represent columns, while ordinary word spacing stays within a cell.
    if (end === undefined || piece.x - end >= 18) cells.push([piece]);
    else previous.push(piece);
  }
  return cells;
}

function alignColumns(header: TextPiece[][], cells: TextPiece[][]) {
  if (cells.length < 2 || cells.length > header.length) return;
  const aligned: TextPiece[][] = header.map(() => []);
  let previous = -1;
  for (const cell of cells) {
    let closest = -1;
    let distance = 12;
    for (let i = previous + 1; i < header.length; i++) {
      const column = header[i];
      const offset = Math.min(
        Math.abs(cell[0].x - column[0].x),
        Math.abs(cell[cell.length - 1].end - column[column.length - 1].end),
      );
      if (offset < distance) {
        closest = i;
        distance = offset;
      }
    }
    if (closest < 0) return;
    aligned[closest] = cell;
    previous = closest;
  }
  return aligned;
}

function paragraph(pieces: TextPiece[], spaceAfter = 50) {
  const rtl = pieces.length > 0 && pieces.every((piece) => piece.rtl);
  const order = rtl ? [...pieces].reverse() : pieces;
  const children = order.map((piece, index) => {
    const previous = order[index - 1];
    const gap = previous
      ? rtl ? previous.x - piece.end : piece.x - previous.end
      : 0;
    const space = previous && gap > 1 && !/\s$/.test(previous.text) && !/^\s/.test(piece.text) ? " " : "";
    return new TextRun({ text: space + piece.text, size: Math.round(piece.height * 2), rightToLeft: piece.rtl });
  });
  return new Paragraph({ children, bidirectional: rtl, spacing: { after: spaceAfter } });
}

function table(rows: TextPiece[][][], width: number) {
  return new Table({
    width: { type: WidthType.DXA, size: width },
    layout: TableLayoutType.AUTOFIT,
    margins: { top: 60, bottom: 60, left: 90, right: 90 },
    rows: rows.map((cells) => new TableRow({
      cantSplit: true,
      children: cells.map((cell) => new TableCell({ children: [paragraph(cell, 0)] })),
    })),
  });
}

function editableContent(rows: TextRow[], width: number) {
  const children: (Paragraph | Table)[] = [];
  const cells = rows.map(rowCells);
  for (let i = 0; i < rows.length;) {
    const group = [cells[i]];
    let end = i + 1;
    while (end < rows.length && rows[end].y - rows[end - 1].y < 38) {
      const aligned = alignColumns(cells[i], cells[end]);
      if (!aligned) break;
      group.push(aligned);
      end++;
    }
    if (group.length > 1) {
      children.push(table(group, width));
    } else {
      const gap = rows[i + 1]?.y - rows[i].y;
      const spaceAfter = Number.isFinite(gap) && gap > rows[i].pieces[0].height * 1.65 ? 160 : 50;
      children.push(paragraph(rows[i].pieces, spaceAfter));
    }
    i = end;
  }
  return children;
}

function recognizedRows(tsv: string, scale: number) {
  const pieces: TextPiece[] = [];
  for (const line of tsv.split(/\r?\n/)) {
    const columns = line.split("\t");
    if (columns[0] !== "5") continue; // TSV level 5 is a recognized word.
    const text = columns.slice(11).join("\t").trim();
    const [left, top, width, height] = columns.slice(6, 10).map(Number);
    if (!text || ![left, top, width, height].every(Number.isFinite) || width <= 0 || height <= 0) continue;
    pieces.push({
      text,
      x: left / scale,
      y: (top + height) / scale,
      end: (left + width) / scale,
      height: Math.max(6, Math.min(72, height * 1.15 / scale)),
      rtl: false,
    });
  }
  return groupTextRows(pieces);
}

function pdfAssetOptions() {
  const assetRoot = path.dirname(require.resolve("pdfjs-dist/package.json"));
  const assets = (folder: string) => path.join(assetRoot, folder).replace(/\\/g, "/") + "/";
  return {
    standardFontDataUrl: assets("standard_fonts"),
    cMapUrl: assets("cmaps"),
    cMapPacked: true,
    wasmUrl: assets("wasm"),
    useSystemFonts: true,
  };
}

export async function pdfToImageDocx(buffer: Buffer) {
  const pdf = await openPdfForRaster(buffer, pdfAssetOptions());
  try {
    if (pdf.numPages > 100) throw new InvalidDocumentError("Split the PDF into files of 100 pages or fewer for image-based Word export.");
    const sections: ISectionOptions[] = [];
    let totalBytes = 0;
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const viewport = page.getViewport({ scale: 1 });
      const { width, height } = pageSize(page);
      const scale = Math.min(2, 1920 / Math.max(viewport.width, viewport.height));
      if (Math.min(viewport.width, viewport.height) * scale < 1) {
        throw new InvalidDocumentError("This PDF contains a page too narrow to export.");
      }
      const image = Buffer.from(await renderPdfPage(pdf, i, scale));
      totalBytes += image.length;
      if (totalBytes > 32 * 1024 * 1024) throw new InvalidDocumentError("The rendered PDF is too large. Split it into smaller files and retry.");
      const fit = Math.min(1, (width - 6) / width, (height - 6) / height);
      const size = (points: number) => Math.max(1, Math.floor(points * Math.max(0, fit) * 96 / 72));
      sections.push(section(page, [new Paragraph({
        alignment: AlignmentType.CENTER,
        children: [new ImageRun({ type: "png", data: image, transformation: { width: size(width), height: size(height) } })],
      })], 0));
      page.cleanup();
    }
    return await Packer.toBuffer(new Document({ sections }));
  } finally {
    await pdf.destroy();
  }
}

export async function pdfToDocx(buffer: Buffer, onOcrUsed?: () => void) {
  const pdfOptions = pdfAssetOptions();
  const pdf = await parseDocument("PDF", () => getDocumentProxy(new Uint8Array(buffer), pdfOptions));
  const ocr = createPdfOcr(buffer, pdfOptions);
  try {
    const sections: ISectionOptions[] = [];
    let hasText = false;
    let usedOcr = false;
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      let rows = await textRows(page);
      if (!rows.length) {
        const size = page.getViewport({ scale: 1 });
        const result = await ocr.recognize(i, size);
        rows = recognizedRows(result.tsv, result.scale);
        usedOcr ||= rows.length > 0;
      }
      hasText ||= rows.length > 0;
      const { width, height } = pageSize(page);
      const margins = Math.min(pageBorder, width / 8, height / 8);
      const children = rows.length
        ? editableContent(rows, twips(width - 2 * margins))
        : [new Paragraph("[No readable text was found on this page.]")];
      sections.push(section(page, children, twips(margins)));
      page.cleanup();
    }
    if (!hasText) {
      throw new InvalidDocumentError("No readable text was found. Try a clearer scan with English text.");
    }

    const result = await Packer.toBuffer(new Document({ sections }));
    if (usedOcr) onOcrUsed?.();
    return result;
  } finally {
    await Promise.all([ocr.close(), pdf.destroy()]);
  }
}
