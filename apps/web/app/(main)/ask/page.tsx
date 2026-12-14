import Link from "next/link";
import { askContext, month, shiftMonth, todayKey } from "@/lib/ledger";
import { readQuestion, type Measure } from "@/lib/ask";
import { maybeTenantId } from "@/lib/db";
import { usd, range } from "@/lib/format";
import { LedgerHeader, Panel } from "@/components/ledger-ui";
import { WaitingForGuesty } from "@/components/ui";

const WORD: Record<Measure, string> = { owner: "paid to the owner", lumina: "earned by Lumina", gross: "booked", nights: "nights booked", taxes: "tax collected", stays: "stays", commission: "Lumina commission" };

export default async function AskPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const sp = await searchParams;
  const head = <LedgerHeader eyebrow="Ask Ledger" title="Ask anything about the money." sub="Plain questions, exact answers from the bookings, with every number linked to the stays behind it. Ledger never guesses." />;
  if (!(await maybeTenantId())) return (<>{head}<WaitingForGuesty /></>);
  const q = (sp.q ?? "").slice(0, 200).trim();
  const lastM = month(shiftMonth(todayKey().slice(0, 7), -1)).label.split(" ")[0];
  let body = null;
  let examples = [`What did the owner of Lake Norman earn in ${lastM}?`, "How much did Lumina earn this year?", "How many nights at Moonstone in Q4?", `How much tax did Alma Ave collect in ${lastM}?`];
  const lm = month(shiftMonth(todayKey().slice(0, 7), -1));
  const ctx = await askContext(lm.from, lm.to);
  const byGross = new Map<string, bigint>();
  for (const s of ctx.stays) byGross.set(s.home, (byGross.get(s.home) ?? 0n) + s.payout);
  const top = [...byGross.entries()].sort((a, b) => Number(b[1] - a[1])).map(([h]) => h).slice(0, 3);
  if (top.length) examples = [`What did ${top[0]} net in ${lastM}?`, "How much did Lumina earn this year?", `How many nights at ${top[1] ?? top[0]} in Q4?`, `How much tax did ${top[2] ?? top[0]} collect in ${lastM}?`];
  if (q) {
    const parsed = readQuestion(q, ctx.homes, ctx.owners);
    if (!parsed) body = <Panel title="Answer"><p style={{ margin: 0 }}>I couldn't tell which home or owner that's about. Try naming one, like <i>{examples[0]}</i></p></Panel>;
    else {
      const { stays } = await askContext(parsed.from, parsed.to);
      const mine = stays.filter((s) => (parsed.homeId ? s.propertyId === parsed.homeId : parsed.ownerId ? s.owners.some((o) => o.partyId === parsed.ownerId) : true));
      const val = (s: (typeof mine)[number]): bigint => {
        switch (parsed.measure) {
          case "owner": return parsed.ownerId ? s.owners.find((o) => o.partyId === parsed.ownerId)?.amount ?? 0n : s.ownerNet;
          case "lumina": return s.luminaNet; case "gross": return s.payout; case "taxes": return s.taxes; case "commission": return s.commission;
          case "nights": return BigInt(s.nights); case "stays": return 1n;
        }
      };
      const total = mine.reduce((a, s) => a + val(s), 0n);
      const count = parsed.measure === "nights" || parsed.measure === "stays";
      const byMonth = new Map<string, bigint>();
      for (const s of mine) byMonth.set(s.checkOut.slice(0, 7), (byMonth.get(s.checkOut.slice(0, 7)) ?? 0n) + val(s));
      const who = parsed.homeName ?? parsed.ownerName ?? "All homes";
      const issues = mine.filter((s) => s.issue).length;
      body = (
        <Panel title="Answer">
          <div className="muted">{who} · {WORD[parsed.measure]} · {parsed.periodLabel}</div>
          <div className="answer-big">{count ? total.toString() : usd(total)}</div>
          <p style={{ margin: "0 0 12px" }}>{[...byMonth.entries()].sort().map(([k, v]) => `${month(k).short} ${count ? v.toString() : usd(v)}`).join(" · ") || "No stays checked out in that period."}
            {issues ? ` ${issues} ${issues === 1 ? "stay isn't" : "stays aren't"} counted yet because ${issues === 1 ? "it needs" : "they need"} a look.` : ""}</p>
          {mine.length ? (<details open={mine.length <= 12}><summary className="linkish">Built from {mine.length} {mine.length === 1 ? "booking" : "bookings"}</summary>
            <table className="lt" style={{ marginTop: 8 }}><thead><tr><th>Home</th><th>Stay</th><th>Channel</th><th>Booking</th><th className="num">{WORD[parsed.measure]}</th></tr></thead>
              <tbody>{mine.map((s) => (<tr key={s.reservationId}><td><Link href={`/properties/${s.propertyId}`}>{s.home}</Link></td><td className="soft">{range(s.checkIn, s.checkOut)}</td><td className="soft">{s.channel}</td><td className="soft">{s.code ?? ""}</td>
                <td className="num">{s.issue ? <span className="chip warn">{s.issue}</span> : count ? val(s).toString() : usd(val(s))}</td></tr>))}</tbody></table></details>) : null}
        </Panel>);
    }
  }
  return (<>
    {head}
    <div className="cols-main">
      <div className="stack">
        <Panel title="Your question">
          <form action="/ask" className="ask-box"><input name="q" defaultValue={q} placeholder={examples[0]} aria-label="Ask Ledger" autoFocus /><button className="btn-dark" type="submit">Ask</button></form>
        </Panel>
        {body}
      </div>
      <Panel title="Try asking">
        <div className="qa">{examples.map((e) => <Link key={e} href={`/ask?q=${encodeURIComponent(e)}`}>{e}</Link>)}</div>
        <p className="ghost-note" style={{ margin: "12px 0 0" }}>Ledger answers about owner pay, Lumina's share, bookings, nights and taxes for any home, owner, month, quarter or year.</p>
      </Panel>
    </div>
  </>);
}
