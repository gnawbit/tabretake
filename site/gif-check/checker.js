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
  const target = budget.valueAsNumber * 1e6;
  const valid = budget.validity.valid && target > 0;
  notice.textContent = "";
  byId("bar").value = selected && valid ? Math.min(1, selected.size / target) : 0;
  if (!valid) message("Choose a budget from 0.001 to 1,000 MB.", "warn");
  else if (selected) {
    const delta = target - selected.size;
    message(delta < 0 ? Math.ceil(-delta).toLocaleString("en-US") + " bytes over budget" :
      "Within budget · " + Math.floor(delta).toLocaleString("en-US") + " bytes left", delta < 0 ? "warn" : "good");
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
    const header = new Uint8Array(await file.slice(0, 10).arrayBuffer());
    if (current !== attempt) return;
    const signature = String.fromCharCode(...header.slice(0, 6));
    if (!["GIF87a", "GIF89a"].includes(signature) || header.length < 10) throw Error();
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
