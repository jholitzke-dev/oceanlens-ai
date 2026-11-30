export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

export function recordFields(record, fields) {
  if (!record) return '<p class="missing">No real record available.</p>';
  return `<dl>${fields.map(([key, label, formatter]) => {
    const value = record[key];
    const display = value == null
      ? '<span class="missing">not reported</span>'
      : escapeHtml(formatter ? formatter(value) : value);
    return `<dt>${escapeHtml(label)}</dt><dd>${display}</dd>`;
  }).join("")}</dl>`;
}
