const assert = require("node:assert/strict");
const test = require("node:test");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { createCanvas } = require("@napi-rs/canvas");
const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");
const { Open } = require("unzipper");
const { pdfToDocx, pdfToImageDocx } = require("../dist/services/pdfToWord");
const { convertFile } = require("../dist/services/conversionService");

async function sourcePdf(withText = true) {
  const pdf = await PDFDocument.create();
  const portrait = pdf.addPage([600, 800]);
  portrait.drawRectangle({ x: 48, y: 610, width: 400, height: 30, color: rgb(.82, .9, .8) });
  if (withText) {
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    portrait.drawText("Invoice 0128", { x: 48, y: 720, size: 20, font });
    for (const [index, row] of [["Item", "Qty", "Amount"], ["Desk lamp", "3", "117.00"], ["Total", "", "117.00"]].entries()) {
      row.forEach((value, column) => {
        portrait.drawText(value, { x: 48 + column * 150, y: 670 - index * 24, size: 11, font });
      });
    }
    const landscape = pdf.addPage([800, 600]);
    landscape.drawText("Quarterly report", { x: 48, y: 520, size: 20, font });
  }
  return Buffer.from(await pdf.save());
}

async function readDocx(buffer) {
  const { files } = await Open.buffer(buffer);
  const xml = (await files.find((file) => file.path === "word/document.xml").buffer()).toString();
  return { xml, images: files.filter((file) => /^word\/media\/.+\.png$/.test(file.path)) };
}

test("editable Word output keeps page sizes and creates native tables", async () => {
  const { xml, images } = await readDocx(await pdfToDocx(await sourcePdf()));
  assert.match(xml, /Invoice 0128/);
  assert.match(xml, /Quarterly report/);
  const [table] = xml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/);
  const rows = [...table.matchAll(/<w:tr>[\s\S]*?<\/w:tr>/g)].map(([row]) => row);
  assert.equal(rows.length, 3);
  assert.match(rows[1], /Desk lamp[\s\S]*117\.00/);
  assert.match(rows[2], /Total[\s\S]*117\.00/);
  assert.equal((rows[2].match(/<w:tc>/g) ?? []).length, 3);
  assert.equal(images.length, 0);
  const pageSizes = [...xml.matchAll(/<w:pgSz[^>]*>/g)].map(([tag]) => [
    Number(/w:w="(\d+)"/.exec(tag)[1]),
    Number(/w:h="(\d+)"/.exec(tag)[1]),
  ]);
  assert.deepEqual(pageSizes, [[12000, 16000], [16000, 12000]]);
});

test("the old original-format request still returns native Word text and tables", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "docconvert-editable-test-"));
  try {
    const inputPath = path.join(folder, "source.pdf");
    await writeFile(inputPath, await sourcePdf());
    const result = await convertFile({ inputPath, outputDir: folder, toFormat: "docx", mode: "original" });
    const { xml, images } = await readDocx(await readFile(result));
    assert.match(xml, /Invoice 0128/);
    assert.match(xml, /<w:tbl>/);
    assert.equal(images.length, 0);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("picture-based Word output embeds pages without editable document text", async () => {
  const { xml, images } = await readDocx(await pdfToImageDocx(await sourcePdf()));
  assert.equal(images.length, 2);
  assert.equal((xml.match(/<w:drawing>/g) ?? []).length, 2);
  assert.doesNotMatch(xml, /Invoice 0128|Quarterly report|<w:tbl>/);
  assert.match(xml, /w:orient="landscape"/);
});

async function scannedPdf() {
  const canvas = createCanvas(1480, 700);
  const context = canvas.getContext("2d");
  context.fillStyle = "white";
  context.fillRect(0, 0, 1480, 700);
  context.fillStyle = "black";
  context.font = "bold 84px sans-serif";
  context.fillText("SCANNED INVOICE", 96, 177);
  context.font = "60px sans-serif";
  context.fillText("Northwind Workshop", 96, 324);
  context.fillText("Amount due: 117.00", 96, 468);
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([600, 800]);
  const image = await pdf.embedPng(canvas.toBuffer("image/png"));
  page.drawImage(image, { x: 42, y: 470, width: 516, height: 244 });
  return Buffer.from(await pdf.save());
}

test("scanned pages become editable Word text using the included OCR model", async () => {
  let usedOcr = false;
  const { xml, images } = await readDocx(await pdfToDocx(await scannedPdf(), () => { usedOcr = true; }));
  assert.equal(usedOcr, true);
  assert.match(xml, /<w:t[^>]*>SCANNED<\/w:t>/);
  assert.match(xml, /<w:t[^>]*> INVOICE<\/w:t>/);
  assert.match(xml, /117\.00/);
  assert.equal(images.length, 0);
});

test("blank PDFs get a readable error instead of a picture-only download", async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([600, 800]);
  await assert.rejects(pdfToDocx(Buffer.from(await pdf.save())), /No readable text/);
});
