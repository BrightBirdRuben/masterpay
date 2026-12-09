/* Browser-side invoice reading. The invoice stays in the browser until the user submits.
   PDF.js extracts an embedded text layer; Tesseract.js OCRs scans and images locally. */
(function () {
  const PDFJS_VERSION = "3.11.174";
  const PDFJS_SRC = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VERSION}/pdf.min.js`;
  const PDFJS_WORKER = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VERSION}/pdf.worker.min.js`;
  const TESSERACT_SRC = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[data-src="${src}"]`);
      if (existing?.dataset.loaded === "true") return resolve();
      if (existing) {
        existing.addEventListener("load", resolve, { once: true });
        existing.addEventListener("error", reject, { once: true });
        return;
      }
      const script = document.createElement("script");
      script.src = src;
      script.async = true;
      script.dataset.src = src;
      script.onload = () => { script.dataset.loaded = "true"; resolve(); };
      script.onerror = () => reject(new Error("De gratis uitleesmodule kon niet worden geladen. Controleer je internetverbinding."));
      document.head.appendChild(script);
    });
  }

  async function getPdfText(file) {
    await loadScript(PDFJS_SRC);
    if (!window.pdfjsLib) throw new Error("PDF-uitlezing is niet beschikbaar.");
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const pdf = await window.pdfjsLib.getDocument({ data: bytes }).promise;
    let text = "";
    const pageCount = Math.min(pdf.numPages, 4);
    for (let pageNum = 1; pageNum <= pageCount; pageNum += 1) {
      const page = await pdf.getPage(pageNum);
      const content = await page.getTextContent();
      text += content.items.map(item => `${item.str || ""}${item.hasEOL ? "\n" : " "}`).join("");
    }
    if (text.replace(/\s/g, "").length > 50) return text;

    await loadScript(TESSERACT_SRC);
    if (!window.Tesseract) throw new Error("OCR is niet beschikbaar.");
    const worker = await window.Tesseract.createWorker("nld+eng", 1, {
      logger: message => window.dispatchEvent(new CustomEvent("invoice-ocr-progress", { detail: message }))
    });
    try {
      text = "";
      for (let pageNum = 1; pageNum <= pageCount; pageNum += 1) {
        const page = await pdf.getPage(pageNum);
        const viewport = page.getViewport({ scale: 1.7 });
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
        const result = await worker.recognize(canvas);
        text += result.data.text + "\n";
        canvas.width = 0;
        canvas.height = 0;
      }
      return text;
    } finally {
      await worker.terminate();
    }
  }

  async function getImageText(file) {
    await loadScript(TESSERACT_SRC);
    if (!window.Tesseract) throw new Error("OCR is niet beschikbaar.");
    const worker = await window.Tesseract.createWorker("nld+eng", 1, {
      logger: message => window.dispatchEvent(new CustomEvent("invoice-ocr-progress", { detail: message }))
    });
    try {
      const result = await worker.recognize(file);
      return result.data.text;
    } finally {
      await worker.terminate();
    }
  }

  function xmlText(file) {
    return file.text().then(text => {
      const doc = new DOMParser().parseFromString(text, "application/xml");
      if (doc.querySelector("parsererror")) throw new Error("Dit XML-bestand lijkt geen geldige factuur te bevatten.");
      return doc.documentElement.textContent || "";
    });
  }

  function normalizeDate(raw) {
    if (!raw) return "";
    if (/^\d{4}-/.test(raw)) {
      const [year, month, day] = raw.split("-").map(Number);
      const date = new Date(Date.UTC(year, month - 1, day));
      return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? raw : "";
    }
    const [dayRaw, monthRaw, yearRaw] = raw.split(/[./-]/);
    let year = Number(yearRaw);
    if (year < 100) year += year < 70 ? 2000 : 1900;
    const day = Number(dayRaw), month = Number(monthRaw);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return "";
    return [String(year), String(month).padStart(2, "0"), String(day).padStart(2, "0")].join("-");
  }

  function parseDateNearLabel(text, labels) {
    const label = new RegExp("(?: " + labels + ")", "i").exec(text);
    if (!label) return "";

    const tail = text.slice(label.index + label[0].length);
    const adjacent = tail.match(/^\D{0,32}(\d{1,2}[./-]\d{1,2}[./-]\d{2,4}|\d{4}-\d{2}-\d{2})/i);
    if (adjacent) {
      const date = normalizeDate(adjacent[1]);
      if (date) return date;
    }

    // Some invoices print a whole row of headings first, then the values in a second row.
    // Match the date by its column position in that nearby heading group.
    const before = text.slice(Math.max(0, label.index - 180), label.index);
    const earlierDateHeadings = before.match(/\b(?:factuurdatum|datum factuur|invoice date|date of invoice|vervaldatum|te betalen voor|uiterste betaaldatum|due date|payment due)\b/gi) || [];
    const nearby = text.slice(label.index, label.index + 420);
    const dates = [...nearby.matchAll(/\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}[./-]\d{1,2}[./-]\d{2,4})\b/g)];
    return normalizeDate(dates[earlierDateHeadings.length]?.[0] || "");
  }

  function parseAmount(text) {
    // Allow symbols and brackets between a total label and the number, e.g. "Totaal te betalen (€): 435,60".
    const match = text.match(/(?:totaal\s*(?:te\s*betalen|incl\.?\s*(?:btw|vat))|te\s*betalen|grand\s*total|total\s*due)[^\d]{0,48}(\d[\d.,\s]*[,.]\d{2})/i);
    if (!match) return "";
    let value = match[1].replace(/\s/g, "");
    const comma = value.lastIndexOf(","), dot = value.lastIndexOf(".");
    if (comma >= 0 && dot >= 0) {
      value = comma > dot ? value.replace(/\./g, "").replace(",", ".") : value.replace(/,/g, "");
    } else if (comma >= 0) {
      value = value.replace(/,/g, ".");
    } else if ((value.match(/\./g) || []).length > 1) {
      value = value.replace(/\./g, "");
    }
    const amount = Number(value);
    return Number.isFinite(amount) ? amount : "";
  }

  function parseDebtor(text) {
    const labelPattern = /\b(?:klant|customer|debiteur|debtor|bill\s*to)\b/i;
    const label = labelPattern.exec(text);
    if (!label) return "";
    const tail = text.slice(label.index + label[0].length, label.index + 260);
    const headingPattern = /\b(?:factuurdatum|invoice date|vervaldatum|due date|btw-datum|vat date)\b/gi;
    const headings = [...tail.matchAll(headingPattern)];
    if (!headings.length) return "";
    const lastHeading = headings[headings.length - 1];
    const row = tail.slice(lastHeading.index + lastHeading[0].length);
    const firstDate = row.search(/\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}[./-]\d{1,2}[./-]\d{2,4})\b/);
    let value = firstDate >= 0 ? row.slice(0, firstDate) : row;
    value = value.replace(/\b(?:BE\s*)?\d{4}(?:[.\s]?\d{3}){2}\b/gi, " ");
    value = value.replace(/\s+/g, " ").trim();
    return value;
  }

  function parseCreditor(text) {
    const vatLabels = [...text.matchAll(/\bBTW\s*(?:Nr\.?|nummer)\s*:?\s*BE\s*[\d.\s]{8,}/gi)];
    if (!vatLabels.length) return "";
    const beforeVat = text.slice(0, vatLabels[vatLabels.length - 1].index);
    const lines = beforeVat.split(/\r?\n/).map(line => line.replace(/\s+/g, " ").trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (/^(?:tel(?:efoon)?|e-?mail|bic|iban)\s*:/i.test(line)) continue;
      const name = line.split(/\s+[-–—]\s+/)[0].trim();
      if (name && !/\d/.test(name) && !/^(?:factuur|omschrijving|totaal|btw)\b/i.test(name)) return name;
    }
    return "";
  }

  function parseInvoice(text) {
    const explicitReference = text.match(/(?:factuurnummer|factuur\s*(?:nr\.?|nummer)|invoice\s*(?:no\.?|number))\s*[:#-]?\s*([A-Z0-9][A-Z0-9\/-]{2,})/i)?.[1] || "";
    const headerReference = text.match(/(?:^|\b)factuur\s+([A-Z0-9][A-Z0-9\/-]*(?:\s+[A-Z0-9][A-Z0-9\/-]*)?)/i)?.[1] || "";
    const reference = explicitReference || headerReference;
    const creditor = parseCreditor(text);
    const debtor = parseDebtor(text);
    return {
      reference,
      creditor,
      debtor,
      date: parseDateNearLabel(text, "factuurdatum|datum factuur|invoice date|date of invoice"),
      dueDate: parseDateNearLabel(text, "vervaldatum|te betalen voor|uiterste betaaldatum|due date|payment due"),
      amount: parseAmount(text),
      text: text.slice(0, 12000)
    };
  }

  async function read(file) {
    const name = file.name.toLowerCase();
    let text;
    if (name.endsWith(".xml")) text = await xmlText(file);
    else if (name.endsWith(".pdf")) text = await getPdfText(file);
    else if (/\.(png|jpe?g|webp)$/i.test(name)) text = await getImageText(file);
    else throw new Error("Voor uitlezen kies je een PDF, XML, JPG of PNG. Andere stukken kun je later als bewijs toevoegen.");
    const parsed = parseInvoice(text);
    if (!parsed.reference && !parsed.date && !parsed.dueDate && !parsed.amount) {
      parsed.notice = "We konden geen kerngegevens met voldoende zekerheid herkennen. Vul de velden hieronder zelf in.";
    }
    return parsed;
  }

  window.InvoiceReader = { read };
})();
