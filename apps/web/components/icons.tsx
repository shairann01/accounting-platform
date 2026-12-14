// Simple stroke icons (24px grid), drawn for Lumina Books.
const P = { fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
export const Icon = {
  today: () => <svg viewBox="0 0 24 24" aria-hidden="true" {...P}><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></svg>,
  inbox: () => <svg viewBox="0 0 24 24" aria-hidden="true" {...P}><path d="M22 12h-6l-2 3h-4l-2-3H2" /><path d="M5.5 5h13L22 12v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-6z" /></svg>,
  payouts: () => <svg viewBox="0 0 24 24" aria-hidden="true" {...P}><rect x="2" y="6" width="20" height="13" rx="2" /><circle cx="12" cy="12.5" r="2.5" /><path d="M6 10v5M18 10v5" /></svg>,
  bank: () => <svg viewBox="0 0 24 24" aria-hidden="true" {...P}><path d="M3 10l9-6 9 6" /><path d="M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 21h18" /></svg>,
  homes: () => <svg viewBox="0 0 24 24" aria-hidden="true" {...P}><path d="M3 11l9-7 9 7" /><path d="M5 10v10h14V10" /><path d="M10 20v-5h4v5" /></svg>,
  owners: () => <svg viewBox="0 0 24 24" aria-hidden="true" {...P}><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20c.8-3.5 3.4-5.5 6.5-5.5s5.7 2 6.5 5.5" /><circle cx="17" cy="9" r="2.5" /><path d="M17.5 14.5c2 .4 3.4 2 4 4.5" /></svg>,
  books: () => <svg viewBox="0 0 24 24" aria-hidden="true" {...P}><path d="M4 4.5A1.5 1.5 0 0 1 5.5 3H20v15H5.5A1.5 1.5 0 0 0 4 19.5z" /><path d="M4 19.5A1.5 1.5 0 0 0 5.5 21H20M8 7h8M8 11h6" /></svg>,
  start: () => <svg viewBox="0 0 24 24" aria-hidden="true" {...P}><path d="M5 21V4M5 4h11l-2 4 2 4H5" /></svg>,
  empty: () => <svg viewBox="0 0 24 24" aria-hidden="true" {...P}><path d="M3 11l9-7 9 7" /><path d="M5 10v10h14V10" /><path d="M9.5 15.5l5-5M14.5 15.5l-5-5" opacity=".6" /></svg>,
  clock: () => <svg viewBox="0 0 24 24" aria-hidden="true" {...P}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>,
  check: () => <svg viewBox="0 0 24 24" aria-hidden="true" {...P}><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>,
  reconcile: () => <svg viewBox="0 0 24 24" aria-hidden="true" {...P}><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M7 9h10M7 13h6M7 17h4" /></svg>,
  statements: () => <svg viewBox="0 0 24 24" aria-hidden="true" {...P}><path d="M6 3h9l4 4v14H6z" /><path d="M9 11h7M9 15h7M9 7h4" /></svg>,
  taxes: () => <svg viewBox="0 0 24 24" aria-hidden="true" {...P}><path d="M6 3h12v18l-3-2-3 2-3-2-3 2z" /></svg>,
  reports: () => <svg viewBox="0 0 24 24" aria-hidden="true" {...P}><path d="M5 20V12M10 20V6M15 20v-9M20 20V9" /></svg>,
  ask: () => <svg viewBox="0 0 24 24" aria-hidden="true" {...P}><path d="M4 5h16v11H9l-5 4z" /></svg>,
  owner: () => <svg viewBox="0 0 24 24" aria-hidden="true" {...P}><circle cx="12" cy="8" r="3.5" /><path d="M5 20c1-3.6 3.8-5.5 7-5.5s6 1.9 7 5.5" /></svg>,
  deposits: () => <svg viewBox="0 0 24 24" aria-hidden="true" {...P}><path d="M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z" /><path d="M9 12l2 2 4-4" /></svg>,
  chev: () => <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" {...P}><path d="M9 6l6 6-6 6" /></svg>,
};
