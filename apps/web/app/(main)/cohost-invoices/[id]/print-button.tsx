"use client";
export function PrintButton() {
  return <button className="btn-light" type="button" onClick={() => window.print()}>Print or save as PDF</button>;
}
