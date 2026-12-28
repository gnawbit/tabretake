"use strict";
const byId = id => document.getElementById(id);
const zone = byId("zone"), picker = byId("picker"), preview = byId("preview");
const budget = byId("budget"), path = byId("path"), alt = byId("alt");
const markdown = byId("markdown"), copy = byId("copy"), notice = byId("copyStatus");
const statusLine = byId("status");
let selected, src, attempt = 0;

function message(text, state = "") {
  statusLine.textContent = text;
  statusLine.dataset.state = state;
}

function update() {
  const target = Math.round(budget.valueAsNumber * 1e6);
  const valid = budget.validity.valid && target > 0;
  notice.textContent = "";
  byId("bar").value = selected && valid ? Math.min(1, selected.size / target) : 0;
  if (!valid) message("Choose a budget from 0.001 to 1,000 MB.", "warn");
  else if (selected) {
    const delta = target - selected.size;
    const amount = Math.abs(delta).toLocaleString("en-US") + (Math.abs(delta) === 1 ? " byte" : " bytes");
    message(delta < 0 ? amount + " over budget" : "Within budget · " + amount + " left", delta < 0 ? "warn" : "good");
  } else message("Choose a GIF to compare its size with your budget.");
  const name = path.value.trim().replaceAll("\\", "/");
  const parts = name.split("/");
  const safe = name && !name.includes(":") && parts.every(p => p && p !== "." && p !== "..") && /\.gif$/i.test(name);
  const label = alt.value.trim().replace(/[\\[\]<>*_~\x60&!]/g, "\\$&");
  const encoded = parts.map(p => encodeURIComponent(p).replaceAll("(", "%28").replaceAll(")", "%29")).join("/");
  if (selected && !safe) notice.textContent = "Use a relative GIF path like docs/demo.gif.";
  else if (selected && !label) notice.textContent = "Add a description.";
  markdown.value = selected && safe && label ? "![" + label + "](" + encoded + ")" : "";
  copy.disabled = !markdown.value;
}

// A browser can display a partial first frame even when the file ends mid-block.
// Follow GIF block lengths so a trailer byte inside compressed data cannot end the scan.
async function hasTrailer(file, current) {
  const header = new Uint8Array(await file.slice(0, 13).arrayBuffer());
  if (header.length !== 13 || !["GIF87a", "GIF89a"].includes(String.fromCharCode(...header.slice(0, 6)))) return false;
  const paletteBytes = packed => packed & 0x80 ? 3 * (2 << (packed & 7)) : 0;
  let offset = 13 + paletteBytes(header[10]);
  let state = "block";
  let image = false;
  const reader = file.stream().getReader();
  try {
    while (current === attempt) {
      const { value: chunk, done } = await reader.read();
      if (done) return false;
      while (offset < chunk.length) {
        const byte = chunk[offset++];
        if (state === "descriptor") {
          offset += paletteBytes(byte) + 1; // Local palette and LZW minimum code size.
          state = "data";
        } else if (state === "data") {
          if (byte === 0) state = "block";
          else offset += byte;
        } else if (byte === 0x21) {
          offset++; // Extension label.
          state = "data";
        } else if (byte === 0x2c) {
          image = true;
          offset += 8; // Image origin and dimensions precede the packed field.
          state = "descriptor";
        } else {
          return byte === 0x3b && image;
        }
      }
      offset -= chunk.length;
    }
    return false;
  } finally {
    await reader.cancel();
  }
}

async function choose(file) {
  if (!file) return;
  const current = ++attempt;
  if (src) URL.revokeObjectURL(src);
  selected = src = null;
  preview.removeAttribute("src");
  preview.hidden = byId("replace").hidden = true;
  byId("empty").hidden = false;
  byId("details").textContent = path.value = "";
  byId("size").textContent = "— MB";
  update();
  try {
    if (!await hasTrailer(file, current)) throw Error();
    if (current !== attempt) return;
    const url = URL.createObjectURL(file);
    src = url;
    preview.src = url;
    await preview.decode();
    if (current !== attempt) return;
    selected = file;
    byId("empty").hidden = true;
    preview.hidden = byId("replace").hidden = false;
    byId("size").textContent = (file.size < 1e6 ? (file.size / 1000).toFixed(1) + " KB" : (file.size / 1e6).toFixed(2) + " MB");
    byId("details").textContent = preview.naturalWidth + " × " + preview.naturalHeight + " px · " + file.size.toLocaleString("en-US") + " bytes";
    path.value = "docs/" + file.name;
    update();
  } catch {
    if (current !== attempt) return;
    if (src) URL.revokeObjectURL(src);
    src = null;
    preview.removeAttribute("src");
    message("Preview failed. Choose a readable GIF file.", "warn");
  }
}

picker.addEventListener("change", () => {
  choose(picker.files[0]);
  picker.value = "";
});
for (const type of ["dragover", "dragleave", "drop"]) zone.addEventListener(type, e => {
  e.preventDefault();
  zone.classList.toggle("over", type === "dragover");
  if (type === "drop") choose(e.dataTransfer.files[0]);
});
for (const input of [budget, path, alt]) input.addEventListener("input", update);
copy.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(markdown.value);
    notice.textContent = "Copied";
  } catch {
    markdown.select();
    notice.textContent = "Select Copy in your browser.";
  }
});
