import type { CSSProperties } from "react";
import { me } from "@/lib/me";

/** "Your name" box, shown only on the shared sign-in. People signed in as themselves are recorded by name automatically. */
export async function WhoField({ placeholder = "Your name", style, required }: { placeholder?: string; style?: CSSProperties; required?: boolean }) {
  const m = await me();
  if (m?.kind === "user") return null;
  return <input name="by" placeholder={placeholder} style={style} aria-label="Your name" required={required} />;
}
