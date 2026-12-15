/**
 * Rekenwerk voor het vandaag-scherm (app/vandaag): welke afspraak de volgende
 * is, hoe de afteller eruitziet en welke status een rij toont. Los van React,
 * zodat het te testen is zonder een pagina op te bouwen.
 */

/** Een dag-afspraak heeft alleen een datum ("2026-12-15"), geen tijdstip. */
function startMs(start: string | null): number | null {
  if (!start || start.length === 10) return null;
  const ms = new Date(start).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Is deze afspraak al begonnen? Een dag-afspraak telt als begonnen: die
 * hoort bij vandaag en heeft geen moment waarop hij "nog moet komen".
 */
export function isBegonnen(start: string | null, nu: number): boolean {
  const ms = startMs(start);
  return ms === null ? true : ms <= nu;
}

/** De eerstvolgende afspraak met een tijdstip dat nog moet komen. */
export function volgendeAfspraak<T extends { start: string | null }>(afspraken: T[], nu: number): T | null {
  let beste: T | null = null;
  let besteMs = Infinity;
  for (const a of afspraken) {
    const ms = startMs(a.start);
    if (ms !== null && ms > nu && ms < besteMs) {
      beste = a;
      besteMs = ms;
    }
  }
  return beste;
}

/** Hoe lang nog tot `doel`: "58:42" onder het uur, anders "1:02:10". */
export function aftelTekst(doel: string | null, nu: number): string {
  const ms = startMs(doel);
  if (ms === null) return "";
  const s = Math.max(0, Math.round((ms - nu) / 1000));
  const twee = (n: number) => String(n).padStart(2, "0");
  const uur = Math.floor(s / 3600);
  const min = Math.floor((s % 3600) / 60);
  return uur > 0 ? `${uur}:${twee(min)}:${twee(s % 60)}` : `${twee(min)}:${twee(s % 60)}`;
}

/** Google Maps-route naar het adres; alleen het adres gaat mee, geen titel of klant. */
export function routeUrl(adres: string): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(adres.trim())}`;
}

/**
 * Wat een rij toont:
 *  - "geupload"  al het werk voor dit adres is binnen
 *  - "uploaden"  de afspraak is begonnen en er ontbreekt nog iets
 *  - "volgende"  de eerstvolgende afspraak
 *  - "straks"    komt later vandaag, nog niets te doen
 *  - null        niets om te tonen (geen dienst waar deze opnemer iets mee kan)
 */
export type RijStand = "geupload" | "uploaden" | "volgende" | "straks" | null;

export function rijStand(args: {
  /** Per dienst op dit adres: is die klaar? Leeg = niets te volgen. */
  onderdelen: boolean[];
  begonnen: boolean;
  isVolgende: boolean;
}): RijStand {
  const { onderdelen, begonnen, isVolgende } = args;
  if (onderdelen.length > 0 && onderdelen.every(Boolean)) return "geupload";
  if (isVolgende) return "volgende";
  if (onderdelen.length === 0) return null;
  return begonnen ? "uploaden" : "straks";
}
