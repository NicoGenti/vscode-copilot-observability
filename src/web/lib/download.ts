/**
 * Client-side export download. Not HTTP: the server already returned the
 * rendered document as text, so this only turns it into a Blob and clicks a
 * temporary anchor. The object URL is always revoked.
 */

import type { ExportResponse } from "./apiTypes.ts";

export function downloadExport(result: ExportResponse): void {
  const blob = new Blob([result.body], { type: result.contentType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = result.filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    URL.revokeObjectURL(url);
  }
}
