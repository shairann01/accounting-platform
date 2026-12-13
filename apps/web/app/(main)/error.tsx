"use client";
export default function ErrorPage({ reset }: { error: Error; reset: () => void }) {
  return (
    <div className="empty">
      <h3>This page couldn't load</h3>
      <p>Something went wrong reading the books. Nothing was changed. Try again, and if it keeps happening, tell Claude which page it was.</p>
      <button className="btn" onClick={reset}>Try again</button>
    </div>
  );
}
