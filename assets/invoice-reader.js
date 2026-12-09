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

  function reconstructPdfPage(items) {
    const rows = [];
    for (const item of items) {
      const value = String(item.str || "").trim();
      if (!value) continue;
      const transform = item.transform || [];
      const x = Number(transform[4]) || 0;
      const y = Number(transform[5]) || 0;
      const fontSize = Math.max(6, Math.hypot(Number(transform[0]) || 0, Number(transform[1]) || 0));
      let row = rows.find(candidate => Math.abs(candidate.y - y) <= Math.max(2, fontSize * 0.22));
      if (!row) {
        row = { y, items: [] };
        rows.push(row);
      }
      row.items.push({ x, width: Math.max(0, Number(item.width) || 0), value, fontSize });
    }
    return rows.sort((a, b) => b.y - a.y).map(row => {
      const ordered = row.items.sort((a, b) => a.x - b.x);
      let line = "", right = null, lastFont = 10;
      for (const item of ordered) {
        if (right !== null) {
          const gap = item.x - right;
          if (gap > lastFont * 1.35) line += "    ";
          else if (gap > lastFont * 0.18) line += " ";
        }
        line += item.value;
        right = item.x + item.width;
        lastFont = item.fontSize;
      }
      return line;
    }).join("\n");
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
      text += reconstructPdfPage(content.items) + "\n";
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

  function formatVat(raw) {
    const digits = String(raw || "").replace(/\D/g, "").slice(-10);
    return digits.length === 10 ? "BE " + digits.slice(0, 4) + "." + digits.slice(4, 7) + "." + digits.slice(7) : "";
  }

  function vatMatches(text) {
    return [...text.matchAll(/\bBE(?:[\s.]?\d){10}(?![\s.]*\d)/gi)];
  }

  function addressLines(text) {
    return text.split(/\r?\n/).map(line => line.replace(/\s+/g, " ").trim()).filter(Boolean);
  }

  function parseCustomerAddress(text, customerName) {
    const lines = addressLines(text);
    const labelIndex = lines.findIndex(line => /(?:correspondentieadres|facturatieadres|klantadres|debiteurenadres|customer address|bill\s*to)\s*:?/i.test(line));
    if (labelIndex < 0) return "";
    const block = lines.slice(labelIndex, labelIndex + 12);
    const label = /(?:correspondentieadres|facturatieadres|klantadres|debiteurenadres|customer address|bill\s*to)\s*:?/i;
    const cleaned = block.map(line => line.replace(label, "").trim())
      .filter(line => line && line.toLowerCase() !== (customerName || "").toLowerCase());
    const cityIndex = cleaned.findIndex(line => /^\d{4,5}\s+\D/.test(line));
    if (cityIndex < 0) return "";
    const city = cleaned[cityIndex];
    const street = cleaned.slice(Math.max(0, cityIndex - 4), cityIndex)
      .find(line => /\d/.test(line) && !/^\d{4,5}\s+/.test(line)
        && !/\bBE(?:[\s.]?\d){10}\b/i.test(line)
        && !/\b(?:stuks|screening|omschrijving|totaal|btw)\b/i.test(line));
    if (!street) return "";
    const country = cleaned.slice(cityIndex + 1, cityIndex + 3)
      .find(line => /^(?:belgië|belgium|belgique|nederland|netherlands)$/i.test(line));
    return [street, city, country].filter(Boolean).join(", ");
  }

  function parseCreditor(text) {
    const vatLabels = [...text.matchAll(/\bBTW\s*(?:Nr\.?|nummer)\s*:?\s*BE\s*[\d.\s]{8,}/gi)];
    if (!vatLabels.length) return "";
    const beforeVat = text.slice(0, vatLabels[vatLabels.length - 1].index);
    const lines = addressLines(beforeVat);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (/^(?:tel(?:efoon)?|e-?mail|bic|iban)\s*:/i.test(line)) continue;
      const name = line.split(/\s+[-–—]\s+/)[0].trim();
      if (name && !/\d/.test(name) && !/^(?:factuur|omschrijving|totaal|btw)\b/i.test(name)) return name;
    }
    return "";
  }

  function parseCreditorAddress(text, creditorName) {
    const lines = addressLines(text);
    const matching = lines.filter(line => creditorName && line.toLowerCase().startsWith(creditorName.toLowerCase()) && /\s+[-–—]\s+/.test(line)).at(-1);
    if (!matching) return "";
    const parts = matching.split(/\s+[-–—]\s+/).slice(1).map(part => part.trim()).filter(part => /\d/.test(part));
    return parts.join(", ");
  }

  function parseDebtorDetails(text) {
    const label = /\b(?:klant|customer|debiteur|debtor|bill\s*to)\b/i.exec(text);
    if (!label) return { name: "", vat: "", address: "" };
    const tail = text.slice(label.index + label[0].length, label.index + 260);
    const headingPattern = /\b(?:factuurdatum|invoice date|vervaldatum|due date|btw-datum|vat date)\b/gi;
    const headings = [...tail.matchAll(headingPattern)];
    if (!headings.length) return { name: "", vat: "", address: "" };
    const lastHeading = headings[headings.length - 1];
    const row = tail.slice(lastHeading.index + lastHeading[0].length);
    const firstDate = row.search(/\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}[./-]\d{1,2}[./-]\d{2,4})\b/);
    const value = (firstDate >= 0 ? row.slice(0, firstDate) : row).trim();
    const vat = formatVat(value.match(/\bBE(?:[\s.]?\d){10}(?![\s.]*\d)/i)?.[0] || "");
    const name = value.replace(/\bBE(?:[\s.]?\d){10}(?![\s.]*\d)/i, " ").replace(/\s+/g, " ").trim();
    return { name, vat, address: parseCustomerAddress(text, name) };
  }

  function parseCreditorDetails(text) {
    const name = parseCreditor(text);
    const labelledVat = [...text.matchAll(/\bBTW\s*(?:Nr\.?|nummer)\s*:?\s*(BE(?:[\s.]?\d){10})(?![\s.]*\d)/gi)].at(-1)?.[1] || "";
    const vat = formatVat(labelledVat);
    const address = parseCreditorAddress(text, name);
    const email = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0] || "";
    return { name, vat, address, email };
  }

  function parseColumnInvoice(text) {
    const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const debtorName = text.match(/\bNaam\s+([\s\S]*?)\s+Datum\s+\d{1,2}[/-]\d{1,2}[/-]\d{4}/i)?.[1]?.replace(/\s+/g, " ").trim() || "";
    const date = normalizeDate(text.match(/\bDatum\s+(\d{1,2}[/-]\d{1,2}[/-]\d{4})/i)?.[1] || "");
    const debtorStreet = text.match(/\bAdres\s+([\s\S]*?)\s+\b(?:Plaats|Ordernr|Datum|Provincie|Postcode|BTW)\b/i)?.[1]?.replace(/\s+/g, " ").trim() || "";
    const debtorCity = text.match(/\bPlaats\s+([\s\S]*?)\s+\b(?:Provincie|Postcode|Contactpers|BTW)\b/i)?.[1]?.replace(/\s+/g, " ").trim() || "";
    const postcode = text.match(/\bPostcode\s+(\d{4,5})\b/i)?.[1] || "";
    const customerBlock = text.split(/\bKlant\b/i)[1]?.split(/\bAantal\b/i)[0] || "";
    const customerVat = customerBlock.match(/\bBTW\s+(BE[\d.\s]{8,})/i)?.[1] || "";
    const debtorAddress = [debtorStreet, [postcode, debtorCity].filter(Boolean).join(" ")].filter(Boolean).join(", ");
    const headerVatMatch = text.match(/\bBTW\s*:\s*(BE[\d.\s]{8,})/i);
    const creditorVat = formatVat(headerVatMatch?.[1] || "");
    const beforeInvoice = text.slice(0, text.search(/\bFactuurnr\.?\b/i));
    const creditorName = beforeInvoice.match(/\b([A-Z0-9][A-Z0-9 .&-]{1,30}\b(?:bv|nv|comm\.?v\.?|vof))\b/i)?.[1]?.replace(/\s+/g, " ").trim() || "";
    const postalMatch = text.match(/\bB-?\s*(\d{4,5})\s+([A-ZÀ-ÿ][A-ZÀ-ÿ -]+?)\s+\bBTW\s*:/i);
    const prefixBeforePostal = postalMatch ? text.slice(0, postalMatch.index) : "";
    const streetCandidates = [...prefixBeforePostal.matchAll(/\b([A-ZÀ-ÿ][A-Za-zÀ-ÿ.'’-]*(?:\s+[A-ZÀ-ÿ][A-Za-zÀ-ÿ.'’-]*){0,4}\s+\d+[A-Za-z]?)\b/g)];
    const creditorStreet = streetCandidates.at(-1)?.[1]?.replace(/\s+/g, " ").trim() || "";
    const creditorAddress = [creditorStreet, postalMatch ? postalMatch[1] + " " + postalMatch[2].replace(/\s+/g, " ").trim() : ""].filter(Boolean).join(", ");
    const reference = text.match(/\bFactuurnr\.?\s+([A-Z0-9/-]+)/i)?.[1] || "";
    const totalLine = lines.filter(line => /\bTOTAAL\b/i.test(line)).at(-1) || "";
    const amountRaw = [...totalLine.matchAll(/€\s*([\d.]+,\d{2})/g)].at(-1)?.[1] ||
      [...text.matchAll(/\bTOTAAL\b[^\d€]{0,40}€?\s*([\d.]+,\d{2})/gi)].at(-1)?.[1] || "";
    const amount = amountRaw ? Number(amountRaw.replace(/\./g, "").replace(",", ".")) : "";
    const dueDays = Number(text.match(/betaalbaar\s+binnen\s+(?:de\s+)?(\d+)\s+kalenderdagen?/i)?.[1] || 0);
    let dueDate = "";
    if (date && dueDays) {
      const due = new Date(date + "T00:00:00Z");
      due.setUTCDate(due.getUTCDate() + dueDays);
      dueDate = due.toISOString().slice(0, 10);
    } else dueDate = date;
    return { reference, creditor: creditorName, creditorVat, creditorAddress, creditorEmail: "",
      debtor: debtorName, debtorVat: formatVat(customerVat), debtorAddress, date, dueDate, amount, text: text.slice(0, 12000) };
  }

  function parseInvoice(text) {
    if (/\bFactuurnr\.?\b/i.test(text) && /\bNaam\s+.+?\bDatum\b/i.test(text) && /\bAantal\b/i.test(text)) return parseColumnInvoice(text);
    const explicitReference = text.match(/(?:factuurnummer|factuur\s*(?:nr\.?|nummer)|invoice\s*(?:no\.?|number))\s*[:#-]?\s*([A-Z0-9][A-Z0-9\/-]{2,})/i)?.[1] || "";
    const headerReference = text.match(/(?:^|\b)factuur\s+([A-Z0-9][A-Z0-9\/-]*(?:\s+[A-Z0-9][A-Z0-9\/-]*)?)/i)?.[1] || "";
    const reference = explicitReference || headerReference;
    const creditorDetails = parseCreditorDetails(text);
    const debtorDetails = parseDebtorDetails(text);
    return {
      reference,
      creditor: creditorDetails.name,
      creditorVat: creditorDetails.vat,
      creditorAddress: creditorDetails.address,
      creditorEmail: creditorDetails.email,
      debtor: debtorDetails.name,
      debtorVat: debtorDetails.vat,
      debtorAddress: debtorDetails.address,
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
