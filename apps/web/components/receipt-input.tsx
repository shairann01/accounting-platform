"use client";
import { useState } from "react";

/** A file box for receipts that shrinks big phone photos (to about 2000 px, JPEG) before they're sent, so they stay under the 4 MB limit. */
export function ReceiptInput({ required, name = "file" }: { required?: boolean; name?: string }) {
  const [note, setNote] = useState<string | null>(null);
  async function shrink(input: HTMLInputElement) {
    const f = input.files?.[0];
    setNote(null);
    if (!f || !f.type.startsWith("image/") || f.type === "image/heic" || f.size < 1.5 * 1024 * 1024) return;
    try {
      const bmp = await createImageBitmap(f);
      const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
      const c = document.createElement("canvas");
      c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
      c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
      const blob: Blob | null = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.82));
      if (!blob || blob.size >= f.size) return;
      const dt = new DataTransfer();
      dt.items.add(new File([blob], f.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" }));
      input.files = dt.files;
      setNote(`Photo made smaller to send (${(blob.size / 1024 / 1024).toFixed(1)} MB).`);
    } catch { /* keep the original file */ }
  }
  return (<>
    <input type="file" name={name} accept="image/*,application/pdf" capture="environment" required={required} aria-label="Receipt photo or PDF" onChange={(e) => shrink(e.currentTarget)} />
    {note ? <span className="soft" style={{ fontSize: 12 }}>{note}</span> : null}
  </>);
}
