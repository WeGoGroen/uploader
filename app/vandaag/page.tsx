"use client";

import { useCallback, useEffect, useState } from "react";
import { extractGrossFloorArea, extractKlant, matchServices } from "@/lib/calendar-services";
import { adresSleutel, calendarLocationToBagQuery, sameAddress, splitAddress } from "@/lib/address-format";
import type { DraftRecord as ServerDraftRecord } from "@/lib/drafts";
import { useRechten } from "@/components/RechtenProvider";
import { useTaal } from "@/components/TaalProvider";
import { taalLocale, type Taal, type TaalSleutel } from "@/lib/taal";
import {
  energielabelStatus,
  isRecent,
  nenStatus,
  recenteClickUpTaak,
  recenteMediataskOrder,
  type ClickUpTaakSamenvatting,
  type MediataskOrderSamenvatting,
} from "@/lib/afspraak-status";
import { aftelTekst, isBegonnen, rijStand, routeUrl, volgendeAfspraak } from "@/lib/vandaag";

/**
 * Het vandaag-scherm: de volgende afspraak met afteller en route, en daaronder
 * de afspraken van vandaag met per adres of het werk al geüpload is.
 *
 * Bedoeld om op de iPad als icoon op het beginscherm te staan: één blik voor
 * "waar moet ik heen en wat moet ik nog uploaden". Het dashboard blijft de
 * plek voor de uitzonderingen (BAG-controle, handmatig markeren, concepten);
 * dit scherm leest dezelfde bronnen en dezelfde statusregels
 * (lib/afspraak-status.ts), maar toont per afspraak één uitkomst.
 */

interface CalendarEvent {
  id: string;
  summary: string;
  description: string | null;
  location: string | null;
  start: string | null;
  end: string | null;
}

type DraftRecord = Pick<
  ServerDraftRecord,
  "id" | "status" | "soort" | "straatnaam" | "clickupTaskUrl" | "incompleteDocs" | "updatedAt" | "heeftMediatask"
>;

type KlaarMeldingen = Record<"energielabel" | "nen", Set<string>>;
type AgendaFout = { tekst: string } | { sleutel: TaalSleutel };
const GEEN_MELDINGEN: KlaarMeldingen = { energielabel: new Set(), nen: new Set() };

/** Elke vijf minuten opnieuw ophalen, en meteen als het scherm weer in beeld komt. */
const VERVERS_MS = 5 * 60 * 1000;

function formatTime(iso: string | null, taal: Taal): string {
  if (!iso || iso.length === 10) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString(taalLocale(taal), { hour: "2-digit", minute: "2-digit" });
}

async function haalJson<T>(url: string, terugval: T): Promise<T> {
  try {
    const res = await fetch(url, { cache: "no-store" });
    return res.ok ? ((await res.json()) as T) : terugval;
  } catch {
    return terugval;
  }
}

export default function Vandaag() {
  const { t, taal } = useTaal();
  const rechten = useRechten();

  const [events, setEvents] = useState<CalendarEvent[] | null>(null);
  const [calendarError, setCalendarError] = useState<AgendaFout | null>(null);
  const [drafts, setDrafts] = useState<DraftRecord[]>([]);
  const [mediataskOrders, setMediataskOrders] = useState<MediataskOrderSamenvatting[]>([]);
  const [clickupTaken, setClickupTaken] = useState<ClickUpTaakSamenvatting[]>([]);
  const [klaarMeldingen, setKlaarMeldingen] = useState<KlaarMeldingen>(GEEN_MELDINGEN);
  const [refreshing, setRefreshing] = useState(false);
  // null tot de eerste tik: de server kent de klok van het apparaat niet, en
  // een afteller die bij het laden verspringt is erger dan een streepje.
  const [nu, setNu] = useState<number | null>(null);

  const load = useCallback(async () => {
    const agenda = fetch("/api/calendar/today", { cache: "no-store" })
      .then(async (res): Promise<{ events: CalendarEvent[]; fout: AgendaFout | null }> => {
        if (!res.ok) {
          const data = await res.json().catch(() => null);
          return {
            events: [],
            fout: data?.error != null ? { tekst: data.error } : { sleutel: "dashboard.agendaNietGekoppeld" },
          };
        }
        const data = await res.json();
        return { events: (data.events ?? []) as CalendarEvent[], fout: null };
      })
      .catch(() => ({ events: [] as CalendarEvent[], fout: { sleutel: "dashboard.agendaOphalenMislukt" } as AgendaFout }));

    const [a, d, o, k, m] = await Promise.all([
      agenda,
      haalJson<{ drafts?: DraftRecord[] }>("/api/drafts", {}),
      haalJson<{ orders?: MediataskOrderSamenvatting[] }>("/api/mediatask/orders", {}),
      haalJson<{ tasks?: ClickUpTaakSamenvatting[] }>("/api/clickup/tasks", {}),
      haalJson<{ energielabel?: string[]; nen?: string[]; straten?: string[] }>("/api/klaar-melden", {}),
    ]);
    setEvents(a.events);
    setCalendarError(a.fout);
    setDrafts(d.drafts ?? []);
    setMediataskOrders(o.orders ?? []);
    setClickupTaken(k.tasks ?? []);
    setKlaarMeldingen({ energielabel: new Set(m.energielabel ?? m.straten ?? []), nen: new Set(m.nen ?? []) });
  }, []);

  useEffect(() => {
    const eerste = setTimeout(() => void load(), 0);
    const herhaal = setInterval(() => void load(), VERVERS_MS);
    const bijZichtbaar = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", bijZichtbaar);
    return () => {
      clearTimeout(eerste);
      clearInterval(herhaal);
      document.removeEventListener("visibilitychange", bijZichtbaar);
    };
  }, [load]);

  useEffect(() => {
    const tik = () => setNu(Date.now());
    const eerste = setTimeout(tik, 0);
    const klok = setInterval(tik, 1000);
    return () => {
      clearTimeout(eerste);
      clearInterval(klok);
    };
  }, []);

  async function refresh() {
    setRefreshing(true);
    try {
      await load();
    } finally {
      setRefreshing(false);
    }
  }

  const loading = events === null;
  const withAddress = (events ?? []).filter((e) => e.location?.trim());
  const volgende = nu === null ? null : volgendeAfspraak(withAddress, nu);

  // Zelfde keuze als op het dashboard: is één van de concepten voor dit adres
  // al geüpload, dan telt dat, ook als een later concept nog openstaat. Media
  // heeft eigen concepten (soort "media") en mag de status van een
  // energielabel of NEN2580 niet kleuren, en andersom.
  function findDraft(street: string, media: boolean): DraftRecord | null {
    const matches = drafts.filter(
      (d) => (d.soort === "media") === media && isRecent(d.updatedAt) && sameAddress(d.straatnaam, street)
    );
    if (!matches.length) return null;
    return (
      matches.find((d) => d.status === "uploaded" || !!d.clickupTaskUrl) ??
      matches.find((d) => !!d.heeftMediatask) ??
      matches[0]
    );
  }

  const rijen = withAddress.map((e) => {
    const adres = e.location!.trim();
    const { street, cityLine } = splitAddress(adres);
    const bagQuery = calendarLocationToBagQuery(adres);
    const diensten = matchServices(e.summary, e.description);
    const klant = extractKlant(e.description);
    const m2 = extractGrossFloorArea(e.description);
    const draft = findDraft(street, false);
    const mediaDraft = findDraft(street, true);

    // Per dienst op dit adres: is het klaar, en waar ga je heen om het af te maken?
    const onderdelen: { naam: string; klaar: boolean; url: string }[] = [];
    if (diensten.energielabel && rechten.energielabel) {
      const status = energielabelStatus({
        taak: recenteClickUpTaak(clickupTaken, street),
        conceptGeupload: draft?.status === "uploaded" || !!draft?.clickupTaskUrl,
        bijlagesOntbreken: (draft?.incompleteDocs ?? []).length > 0,
        handmatig: klaarMeldingen.energielabel.has(adresSleutel(street)),
      });
      onderdelen.push({
        naam: "Energielabel",
        klaar: status !== null && status !== "onaf",
        url: draft ? `/energielabel?draft=${draft.id}` : `/energielabel?addr=${encodeURIComponent(bagQuery)}`,
      });
    }
    if (diensten.nen && rechten.nen) {
      const status = nenStatus({
        order: recenteMediataskOrder(mediataskOrders, street),
        conceptMetOrder: !!draft?.heeftMediatask,
        handmatig: klaarMeldingen.nen.has(adresSleutel(street)),
      });
      onderdelen.push({
        naam: "NEN2580",
        klaar: status !== null && status !== "onaf",
        url: `/nen?addr=${encodeURIComponent(bagQuery)}${klant ? `&klant=${encodeURIComponent(klant)}` : ""}${m2 ? `&m2=${m2}` : ""}`,
      });
    }
    // Media: als er een media-opname voor dit adres loopt of klaar is, of als
    // de afspraak geen energielabel of NEN2580 noemt (dan is het fotowerk).
    if (rechten.media && (mediaDraft || (!diensten.energielabel && !diensten.nen))) {
      onderdelen.push({
        naam: "Media",
        klaar: mediaDraft?.status === "uploaded",
        url: `/media?addr=${encodeURIComponent(bagQuery)}`,
      });
    }

    const isVolgende = volgende?.id === e.id;
    const stand = rijStand({
      onderdelen: onderdelen.map((o) => o.klaar),
      begonnen: nu === null ? false : isBegonnen(e.start, nu),
      isVolgende,
    });
    const open = onderdelen.find((o) => !o.klaar);
    return {
      id: e.id,
      tijd: formatTime(e.start, taal),
      street,
      regel: [cityLine, onderdelen.map((o) => o.naam).join(" + ")].filter(Boolean).join(" · "),
      stand,
      isVolgende,
      geweest: nu !== null && isBegonnen(e.start, nu),
      url: (open ?? onderdelen[0])?.url ?? null,
    };
  });

  const teVolgen = rijen.filter((r) => r.stand !== null && (r.geweest || r.stand === "geupload"));
  const aantalGeupload = teVolgen.filter((r) => r.stand === "geupload").length;
  const volgendeAdres = volgende ? splitAddress(volgende.location!.trim()) : null;

  return (
    <div className="vd">
      <header className="topline">
        <span className="eyebrow">{t("dashboard.vandaag.titel")}</span>
        {!loading && (
          <button className="btn-refresh" onClick={refresh} disabled={refreshing}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true" className={refreshing ? "spin" : undefined}>
              <path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            {refreshing ? t("dashboard.verversenBezig") : t("dashboard.verversen")}
          </button>
        )}
      </header>

      <section className="vd-hero" aria-label={t("dashboard.vandaag.volgende")}>
        <div className="vd-next">
          <div className="vd-next-klok">
            <span className="vd-kick">{t("dashboard.vandaag.volgende")}</span>
            <span className="vd-cd" aria-live="off">
              {volgende && nu !== null ? aftelTekst(volgende.start, nu) : "–"}
            </span>
          </div>
          <div className="vd-next-adres">
            {volgende && volgendeAdres ? (
              <>
                <span className="vd-next-straat">{volgendeAdres.street}</span>
                <span className="vd-next-meta">
                  {[formatTime(volgende.start, taal), volgendeAdres.cityLine].filter(Boolean).join(" · ")}
                </span>
              </>
            ) : (
              <span className="vd-next-meta">
                {loading
                  ? t("dashboard.laden")
                  : withAddress.length > 0
                    ? t("dashboard.vandaag.allesGeweest")
                    : t("dashboard.vandaag.geenVolgende")}
              </span>
            )}
          </div>
        </div>
        {volgende && (
          <a className="vd-route" href={routeUrl(volgende.location!)} target="_blank" rel="noopener noreferrer">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z" stroke="currentColor" strokeWidth="2.2" strokeLinejoin="round" />
              <circle cx="12" cy="10" r="2.5" stroke="currentColor" strokeWidth="2.2" />
            </svg>
            {t("dashboard.vandaag.navigatie")}
          </a>
        )}
      </section>

      <section className="vd-lijst" aria-label={t("dashboard.afsprakenVandaag")}>
        <div className="vd-lijst-kop">
          <h2>{t("dashboard.afsprakenVandaag")}</h2>
          {teVolgen.length > 0 && (
            <span className="vd-telling">
              {t("dashboard.vandaag.aantalGeupload", { n: aantalGeupload, totaal: teVolgen.length })}
            </span>
          )}
        </div>

        {loading && <p className="note">{t("dashboard.laden")}</p>}

        {!loading && calendarError && (
          <p className="note">
            {"tekst" in calendarError ? calendarError.tekst : t(calendarError.sleutel)}{" "}
            <a href="/instellingen" style={{ color: "var(--accent-text)" }}>
              {t("dashboard.naarInstellingen")}
            </a>
          </p>
        )}

        {!loading && !calendarError && rijen.length === 0 && <p className="note">{t("dashboard.geenAfspraken")}</p>}

        {rijen.length > 0 && (
          <ul className="vd-rijen">
            {rijen.map((r) => (
              <li
                key={r.id}
                className={`vd-rij${r.isVolgende ? " is-volgende" : ""}${r.geweest && r.stand === "geupload" ? " is-klaar" : ""}`}
              >
                <span className={`today-appt-time vd-tijd${r.geweest ? " is-geweest" : ""}`}>{r.tijd || "–"}</span>
                <span className="vd-adres">
                  <span className="vd-straat">{r.street}</span>
                  {r.regel && <span className="vd-regel">{r.regel}</span>}
                </span>
                {r.stand === "geupload" && (
                  <a className="vd-pil is-ok" href={r.url ?? "/"}>
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path d="M5 12l5 5L20 7" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    {t("dashboard.vandaag.geupload")}
                  </a>
                )}
                {r.stand === "uploaden" && r.url && (
                  <a className="vd-pil is-open" href={r.url}>
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path d="M12 19V5M5 12l7-7 7 7" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    {t("dashboard.vandaag.uploaden")}
                  </a>
                )}
                {r.stand === "volgende" && <span className="vd-pil is-volgende">{t("dashboard.vandaag.pilVolgende")}</span>}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
