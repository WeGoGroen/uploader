"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useIkBen } from "@/components/RechtenProvider";
import { useRouter } from "next/navigation";
import type { AddressDetails, AddressSuggestion, NearbyAddress } from "@/lib/pdok";
import TodayAppointments from "@/components/TodayAppointments";
import type { DraftRecord as ServerDraftRecord } from "@/lib/drafts";
import { normalizeForMatch } from "@/lib/address-format";
import { configVoorProduct, configVoorSoort, productVoorSoort } from "@/lib/mediatask-format";
import { meldGestart, startHartslag, type OpnameMelding } from "@/lib/opname-melden";
import { tijdslimiet } from "@/lib/tijdslimiet";
import { useTaal } from "@/components/TaalProvider";
import type { TaalSleutel } from "@/lib/taal";

// Zelfde submap-structuur als het NEN2580-sjabloon in Dropbox ("Voorbeeld
// Map NEN2580"). Optimized staat vooraan: dat is de map waar de opnemer
// tijdens de opname het vaakst een bestand in kiest.
const NEN_DOC_FOLDERS = ["Optimized", "Additionals", "Photo's", "Video", "RAW"] as const;

// Leesbare labels voor de dynamische productconfiguratie-velden van Mediatask
// (die zelf alleen de Engelse veldnaam teruggeven). Sleutels in het
// woordenboek; vertaald bij het renderen.
const MEDIATASK_FIELD_LABELS: Record<string, TaalSleutel> = {
  gross_floor_area: "nen.veld.gross_floor_area",
  option: "nen.veld.option",
  style: "nen.veld.style",
  measurement_type: "nen.veld.measurement_type",
  measurement_date: "nen.veld.measurement_date",
  property_type: "nen.veld.property_type",
  house_type: "nen.veld.house_type",
};

/**
 * Vandaag als jjjj-mm-dd, in Amsterdamse tijd.
 *
 * Niet via toISOString(): dat is UTC, en dan krijgt een opname die 's avonds
 * na tienen wordt weggeschreven de dag ervóór als meetdatum. Op een NEN2580-
 * rapport is dat een datum die niet klopt.
 */
function vandaagIso(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam" }).format(new Date());
}

function mediataskFieldLabel(name: string, t: (sleutel: TaalSleutel) => string): string {
  const sleutel = MEDIATASK_FIELD_LABELS[name];
  return sleutel ? t(sleutel) : name;
}

type DraftRecord = Pick<ServerDraftRecord, "id" | "status" | "straatnaam" | "state">;

interface MediataskAgency {
  id: string;
  name: string;
  code: string;
}
interface MediataskPriority {
  id: string;
  name: string;
  description: string;
}
interface MediataskProductConfigOption {
  name: string;
  type: "select" | "string" | "date" | "number";
  values?: string[];
}
interface MediataskProduct {
  id: number;
  full_name: string;
  short_name: string;
  configuration: MediataskProductConfigOption[];
}

interface DropboxFolder {
  path: string;
  url: string;
}

function houseNumber(a: { huisnummer: number; huisletter: string | null; huisnummertoevoeging?: string | null }) {
  return [a.huisnummer, a.huisletter ?? "", a.huisnummertoevoeging ? `-${a.huisnummertoevoeging}` : ""].join("");
}

/**
 * Koppelt een (net aangemaakte) Mediatask-order aan het bestaande concept,
 * zodat een tweede bezoek aan dit adres dezelfde order terugvindt i.p.v. een
 * nieuwe aan te maken. Best-effort: de order is het echte werk, dit is de
 * boekhouding erna.
 */
function koppelOrderAanConcept(
  draft: DraftRecord,
  orderId: number,
  state: string
): void {
  void fetch("/api/drafts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: draft.id,
      status: draft.status,
      straatnaam: draft.straatnaam,
      state: {
        ...draft.state,
        mediatask: { orderId, state, submittedAt: Date.now() },
      },
    }),
  }).catch(() => {});
}

export default function UploadNen() {
  const router = useRouter();
  const { t } = useTaal();
  // ---------- Stap 1: adres zoeken — identiek aan de ClickUp-opnameflow ----------
  const [query, setQuery] = useState("");
  const [suggestions, setSuggestions] = useState<AddressSuggestion[]>([]);
  const [searching, setSearching] = useState(false);
  const [showManualSearch, setShowManualSearch] = useState(false);

  const [locating, setLocating] = useState(false);
  const [locationError, setLocationError] = useState<string | null>(null);
  const [nearby, setNearby] = useState<NearbyAddress[] | null>(null);

  const [address, setAddress] = useState<AddressDetails | null>(null);
  const [loadingAddress, setLoadingAddress] = useState(false);
  const [editingAddr, setEditingAddr] = useState(false);
  const [addrHuisnummer, setAddrHuisnummer] = useState("");
  const [addrHuisletter, setAddrHuisletter] = useState("");
  const [addrToevoeging, setAddrToevoeging] = useState("");
  const [addrPostcode, setAddrPostcode] = useState("");

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Vaste Dropbox-statusbalk bovenaan, zelfde patroon als de ClickUp-opnameflow —
  // meet de werkelijke hoogte zodat de rest van de pagina niet onder de balk schuift.
  const [pinnedHeadHeight, setPinnedHeadHeight] = useState(0);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const pinnedHeadRef = (el: HTMLDivElement | null) => {
    resizeObserverRef.current?.disconnect();
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      setPinnedHeadHeight(entries[0].contentRect.height + 12);
    });
    ro.observe(el);
    resizeObserverRef.current = ro;
  };

  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (query.trim().length < 3) {
      setSuggestions([]);
      return;
    }
    debounceRef.current = setTimeout(async () => {
      setSearching(true);
      try {
        const res = await fetch(`/api/address/search?q=${encodeURIComponent(query)}`);
        const data = await res.json();
        setSuggestions(data.suggestions ?? []);
      } finally {
        setSearching(false);
      }
    }, 300);
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [query]);

  function startNearbySearch() {
    setLocationError(null);
    setNearby(null);
    setAddress(null);
    setShowManualSearch(false);

    if (!("geolocation" in navigator)) {
      setLocationError(t("nen.locatie.nietOndersteund"));
      return;
    }

    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      async (position) => {
        try {
          const res = await fetch(
            `/api/address/nearby?lat=${position.coords.latitude}&lon=${position.coords.longitude}`
          );
          if (!res.ok) throw new Error("failed");
          const data = await res.json();
          setNearby(data.addresses ?? []);
        } catch {
          setLocationError(t("nen.locatie.ophalenMislukt"));
        } finally {
          setLocating(false);
        }
      },
      (err) => {
        setLocating(false);
        setLocationError(
          err.code === err.PERMISSION_DENIED
            ? t("nen.locatie.geweigerd")
            : t("nen.locatie.onbepaald")
        );
      },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  }

  // Klant-naam uit de agenda-afspraak (indien bekend), om het Mediatask-
  // bureau automatisch te filteren zodra de configuratie geladen is. Wordt
  // expliciet doorgegeven (niet alleen via state) omdat afterAddressSelected
  // anders een verouderde waarde zou kunnen lezen (state is nog niet
  // gecommit binnen dezelfde afhandeling).
  // Wie er ingelogd is; hoort bij de melding dat deze opname loopt, zodat een
  // herinnering bij de juiste persoon terechtkomt.
  // Uit de sessie, niet uit ClickUp: wie geen persoonlijk ClickUp-token heeft
  // (iedereen die geen energielabels doet) kreeg hier null, en dan werd zijn
  // opname zonder naam opgeslagen — werk van niemand, dat bij iedereen in de
  // lijst kwam te staan.
  const account = useIkBen();

  const [klantHint, setKlantHint] = useState<string | null>(null);
  const [grossFloorAreaHint, setGrossFloorAreaHint] = useState<number | null>(null);

  async function selectAddress(suggestion: AddressSuggestion, klant?: string | null, grossFloorArea?: number | null) {
    setNearby(null);
    setSuggestions([]);
    setQuery(suggestion.label);
    setLoadingAddress(true);
    setAddress(null);
    setKlantHint(klant ?? null);
    setGrossFloorAreaHint(grossFloorArea ?? null);
    resetMediataskState();
    try {
      const res = await fetch(`/api/address/details?id=${encodeURIComponent(suggestion.id)}`);
      const data = await res.json();
      const a: AddressDetails | null = data.details ?? null;
      setAddress(a);
      if (a) void afterAddressSelected(a, klant ?? null, grossFloorArea ?? null);
    } finally {
      setLoadingAddress(false);
    }
  }

  // Vanuit "Afspraken vandaag": zoekt direct op het adres uit de afspraak en
  // selecteert de beste match, zodat de tweede kolom meteen gevuld is i.p.v.
  // dat de opnemer nog handmatig een zoekresultaat moet aanklikken.
  async function pickFromAppointment(addressText: string, klant?: string | null, grossFloorArea?: number | null) {
    setQuery(addressText);
    setAddress(null);
    setShowManualSearch(true);
    setSearching(true);
    try {
      const res = await fetch(`/api/address/search?q=${encodeURIComponent(addressText)}`);
      const data = await res.json();
      const best: AddressSuggestion | undefined = data.suggestions?.[0];
      if (best) {
        await selectAddress(best, klant, grossFloorArea);
      } else {
        setSuggestions(data.suggestions ?? []);
      }
    } finally {
      setSearching(false);
    }
  }

  // Vanuit het dashboard via /nen?addr=<adres>&klant=<naam>&m2=<oppervlakte>:
  // meteen doorzoeken en selecteren, zodat je niet opnieuw hoeft te zoeken
  // naar een adres dat je net al in de afsprakenlijst zag staan.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const addr = params.get("addr");
    if (!addr) return;
    const m2 = params.get("m2");
    void pickFromAppointment(addr, params.get("klant"), m2 ? Number(m2) : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Een losse NEN-opname schreef niets naar de server, dus niemand kon zien
  // dát hij liep. Nu wel — inclusief een hartslag, want de tijd tussen twee
  // formulierwijzigingen zegt niets over of iemand nog bezig is.


  function startEditingAddress() {
    if (!address) return;
    setAddrHuisnummer(String(address.huisnummer));
    setAddrHuisletter(address.huisletter ?? "");
    setAddrToevoeging(address.huisnummertoevoeging ?? "");
    setAddrPostcode(address.postcode);
    setEditingAddr(true);
  }

  function saveAddressEdit() {
    setAddress((prev) => {
      if (!prev) return prev;
      const huisnummer = parseInt(addrHuisnummer, 10);
      const next: AddressDetails = {
        ...prev,
        huisnummer: Number.isFinite(huisnummer) ? huisnummer : prev.huisnummer,
        huisletter: addrHuisletter.trim() || null,
        huisnummertoevoeging: addrToevoeging.trim() || null,
        postcode: addrPostcode.trim().toUpperCase(),
      };
      // Was er al een map aangemaakt voor het oude huisnummer, dan hoort die
      // niet meer bij dit adres — weggooien, zodat ensureNenFolder er straks
      // een verse maakt i.p.v. de bestanden in de verkeerde map te zetten.
      if (`${prev.straatnaam} ${houseNumber(prev)}` !== `${next.straatnaam} ${houseNumber(next)}`) {
        setDropboxFolder(null);
        setFileCounts(null);
        setDocFiles({});
        setDocFolderUrls({});
      }
      void afterAddressSelected(next, klantHint, grossFloorAreaHint);
      return next;
    });
    setEditingAddr(false);
  }

  function resetAll() {
    setQuery("");
    setSuggestions([]);
    setNearby(null);
    setLocationError(null);
    setShowManualSearch(false);
    setAddress(null);
    resetMediataskState();
  }

  // ---------- Stap 2: Mediatask-configuratie ----------
  const [dropboxFolder, setDropboxFolder] = useState<DropboxFolder | null>(null);
  // Aanmaken van de projectmap is uitgesteld tot ná de adrescontrole, dus de
  // voortgang en een eventuele fout horen zichtbaar te zijn op de knop die
  // hem aanmaakt i.p.v. in een spinner die eeuwig doordraait.
  const [folderBusy, setFolderBusy] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);
  const folderInFlight = useRef<Promise<DropboxFolder | null> | null>(null);
  const [existingDraft, setExistingDraft] = useState<DraftRecord | null>(null);

  const [config, setConfig] = useState<{
    agencies: MediataskAgency[];
    priorities: MediataskPriority[];
    products: MediataskProduct[];
  } | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [configLoading, setConfigLoading] = useState(false);

  const [productId, setProductId] = useState<number | "">("");
  const [priorityId, setPriorityId] = useState("");
  const [agencyId, setAgencyId] = useState("");
  const [productConfig, setProductConfig] = useState<Record<string, string>>({});
  // Soort plattegrond: leeg is een gewone NEN2580-opname. Huurpuntentelling
  // en commercieel gaan als basisproduct; er staat er altijd hoogstens één aan.
  const [soortPlattegrond, setSoortPlattegrond] = useState<"" | "huurpunten" | "commercieel">("");

  // Handmatige invoer — zichtbaar zolang Mediatask nog niet gekoppeld is (of
  // als de live lijst een keuze niet bevat), zodat het formulier nu al
  // compleet en bruikbaar is. Schakelt vanzelf uit zodra de live config met
  // opties beschikbaar komt.
  const [manualProductId, setManualProductId] = useState("");
  const [manualPriorityId, setManualPriorityId] = useState("");
  const [manualAgencyId, setManualAgencyId] = useState("");
  const [manualConfigRows, setManualConfigRows] = useState<{ key: string; value: string }[]>([
    { key: "house_type", value: "" },
    { key: "style", value: "" },
    { key: "option", value: "" },
  ]);

  /*
    De keuzes meebewaren, zodat een halve opname er nog staat als je terugkomt.

    Alleen het adres werd vastgelegd. Wie halverwege wegklikte en later
    terugkwam, kreeg de makelaar weer op leeg - en dan blokkeert het scherm bij
    "documenten uploaden" op een veld dat je al ingevuld had. Dit zijn de
    keuzes die je zelf maakt; wat uit Mediatask of de agenda komt, wordt toch
    opnieuw opgehaald.
  */
  /*
    Pas opslaan als de bewaarde keuzes zijn teruggezet.

    Zonder deze rem schreef het effect hieronder bij het openen van de pagina
    meteen de lege beginwaarden weg - en wiste daarmee precies de makelaar die
    het moest onthouden. Het laden van config en concept duurt langer dan de
    debounce, dus dat ging altijd mis.
  */
  const [keuzesGeladen, setKeuzesGeladen] = useState(false);

  const nenKeuzes = {
    agencyId,
    manualAgencyId,
    productId,
    manualProductId,
    priorityId,
    manualPriorityId,
    productConfig,
    soortPlattegrond,
  };
  const nenMelding: OpnameMelding | null = address
    ? {
        id: `nen-${address.straatnaam} ${houseNumber(address)}, ${address.woonplaatsnaam}`,
        soort: "nen",
        straatnaam: `${address.straatnaam} ${houseNumber(address)}`,
        postcode: address.postcode,
        woonplaats: address.woonplaatsnaam,
        accountName: account,
        state: { keuzes: nenKeuzes },
      }
    : null;

  useEffect(() => {
    // Ook dit meldeffect wacht op het herstel. Deed het dat niet, dan schreef
    // het bij het openen de nog lege keuzes weg — en /api/drafts vervangt de
    // hele state, dus daarmee was de bewaarde makelaar meteen verdwenen.
    if (!nenMelding || !keuzesGeladen) return;
    meldGestart(nenMelding);
    return startHartslag(nenMelding);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nenMelding?.id, nenMelding?.accountName, keuzesGeladen]);

  // Ook opslaan zodra je iets kiest; het effect hierboven kijkt alleen naar het
  // adres, en dan zou de makelaar pas bij de volgende hartslag vastliggen.
  useEffect(() => {
    if (!nenMelding || !keuzesGeladen) return;
    const timer = setTimeout(() => meldGestart(nenMelding), 800);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agencyId, manualAgencyId, productId, manualProductId, priorityId, manualPriorityId, productConfig, soortPlattegrond, keuzesGeladen]);
  const [extraPhotoUrls, setExtraPhotoUrls] = useState("");
  const [extraDrawingUrls, setExtraDrawingUrls] = useState("");

  const [mtCity, setMtCity] = useState("");
  const [mtStreet, setMtStreet] = useState("");
  const [mtNumber, setMtNumber] = useState("");
  const [mtPostcode, setMtPostcode] = useState("");

  const [fileCounts, setFileCounts] = useState<Record<(typeof NEN_DOC_FOLDERS)[number], number> | null>(null);
  const [filesLoading, setFilesLoading] = useState(false);
  const [docFiles, setDocFiles] = useState<Record<string, { name: string; size: number }[]>>({});
  const [docFolderUrls, setDocFolderUrls] = useState<Record<string, string | null>>({});
  // De Mediatask-order-sectie staat standaard ingeklapt — die gegevens staan
  // al als vinklijst in de adreskaart, het volledige formulier is alleen
  // nodig als je iets wilt aanpassen.
  const [showMediataskForm, setShowMediataskForm] = useState(false);
  // Voordat de documenten open gaan, eerst laten bevestigen dat het
  // automatisch gekozen bureau klopt — dat is de meest foutgevoelige
  // autofill (fuzzy match op de agenda-tekst) en pas hierna zichtbaar.
  const [showAgencyConfirm, setShowAgencyConfirm] = useState(false);
  // "Aanpassen" op de bevestigingspop-up wisselt zonder de pop-up te
  // verlaten naar een klein bureau-keuzeveld, i.p.v. door te springen naar
  // het volledige Mediatask-formulier — dit is verreweg het vaakst het enige
  // wat fout staat.
  const [agencyEditMode, setAgencyEditMode] = useState(false);

  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [result, setResult] = useState<{ orderId: number; state: string } | null>(null);
  const [statusRefreshing, setStatusRefreshing] = useState(false);
  // Voortgang van het aanmaken van de concept-order in de bevestigingspop-up.
  // De order gaat tegenwoordig al bij "Ja, klopt" naar Mediatask, zodat de
  // puntenwolken tijdens het uploaden alvast doorgestuurd kunnen worden —
  // "fout" blokkeert niets: dan valt de flow terug op aanmaken bij het
  // afronden, zoals voorheen.
  const [orderSetup, setOrderSetup] = useState<"idle" | "bezig" | "fout">("idle");
  /*
    Waaróm het aanmaken misging.

    De stand "fout" bestond al, maar werd nergens getoond: het scherm liet
    alleen "bezig" zien. Mislukte het aanmaken, dan sloot de pop-up zonder een
    woord en liep de opnemer door met een opname zonder order — waarna hij pas
    aan het einde, met een klant in huis, de foutmelding kreeg.
  */
  const [orderSetupFout, setOrderSetupFout] = useState<string | null>(null);

  function resetMediataskState() {
    setDropboxFolder(null);
    setFolderBusy(false);
    setFolderError(null);
    setExistingDraft(null);
    setConfig(null);
    setConfigError(null);
    setFileCounts(null);
    setDocFiles({});
    setDocFolderUrls({});
    setShowMediataskForm(false);
    setShowAgencyConfirm(false);
    setAgencyEditMode(false);
    setResult(null);
    setSendError(null);
    setOrderSetup("idle");
    setProductId("");
    setProductConfig({});
    setSoortPlattegrond("");
    setManualProductId("");
    setManualPriorityId("");
    setManualAgencyId("");
    setExtraPhotoUrls("");
    setExtraDrawingUrls("");
  }

  async function refreshFileCounts(folder: { path: string; url: string }) {
    setFilesLoading(true);
    try {
      const results = await Promise.all(
        NEN_DOC_FOLDERS.map((name) =>
          fetch("/api/dropbox/files", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path: `${folder.path}/${name}` }),
          })
            .then((r) => r.json())
            .catch(() => ({ files: [] }))
        )
      );
      const counts = {} as Record<(typeof NEN_DOC_FOLDERS)[number], number>;
      const files: Record<string, { name: string; size: number }[]> = {};
      const urls: Record<string, string | null> = {};
      NEN_DOC_FOLDERS.forEach((name, i) => {
        counts[name] = results[i].files?.length ?? 0;
        files[name] = results[i].files ?? [];
        urls[name] = results[i].url ?? null;
      });
      setFileCounts(counts);
      setDocFiles(files);
      setDocFolderUrls(urls);
    } finally {
      setFilesLoading(false);
    }
  }

  async function afterAddressSelected(a: AddressDetails, klant: string | null = null, grossFloorAreaHintArg: number | null = null) {
    // BAG is de gezaghebbende bron voor het bruto vloeroppervlak — de
    // agenda-notitie (vrije tekst) is alleen een fallback voor het geval de
    // BAG dit object niet registreert.
    const grossFloorArea = a.oppervlakte ?? grossFloorAreaHintArg;
    setConfigLoading(true);
    setMtCity(a.woonplaatsnaam);
    setMtStreet(a.straatnaam);
    setMtNumber(houseNumber(a));
    setMtPostcode(a.postcode);

    const straatEnNummer = `${a.straatnaam} ${houseNumber(a)}`;
    // Ander adres: weer op slot tot de keuzes van dát adres binnen zijn.
    setKeuzesGeladen(false);

    // De Dropbox-map wordt hier bewust NIET aangemaakt. Het adres mag op dit
    // punt nog gecorrigeerd worden ("Aanpassen"), en de mapnaam bevat het
    // huisnummer — een map aanmaken vóór die controle leverde bij elke
    // correctie een tweede map op, met de eerste leeg achtergebleven. De map
    // volgt nu uit ensureNenFolder(), bij het openen van de documenten.

    const configPromise = fetch("/api/mediatask/config", { cache: "no-store" })
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? t("nen.mediatask.onbereikbaar"));
        return data;
      })
      .catch((err) => {
        setConfigError(err instanceof Error ? err.message : t("nen.mediatask.onbereikbaar"));
        return null;
      });

    // De lijst geeft samenvattingen terug zonder formulierstaat; voor de
    // Mediatask-ordergegevens is de volledige opname nodig. Die halen we
    // gericht op voor dit ene adres i.p.v. alles mee te slepen.
    const draftsPromise = fetch("/api/drafts", { cache: "no-store" })
      .then((res) => res.json())
      .then(async (data) => {
        const kort = (data.drafts ?? []).find(
          (d: { straatnaam: string }) => d.straatnaam === straatEnNummer
        );
        if (!kort) return null;
        const vol = await fetch(`/api/drafts/${encodeURIComponent(kort.id)}`, { cache: "no-store" })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null);
        return (vol?.draft ?? null) as DraftRecord | null;
      })
      .catch(() => null);

    const [cfg, draft] = await Promise.all([configPromise, draftsPromise]);

    if (cfg) {
      setConfig(cfg);

      // Standaardproduct: dit is verreweg het meest gebruikte NEN2580-product
      // — scheelt een keuze die de opnemer anders elke keer opnieuw maakt.
      // Kan altijd nog aangepast worden.
      const defaultProduct = cfg.products.find(
        (p: MediataskProduct) => p.full_name === "Floorplanner NEN2580 plans NEW"
      );
      if (defaultProduct) {
        setProductId(defaultProduct.id);
        // Standaardwaarden: 3D-uitvoering, standaardstijl, meting type A,
        // meetdatum = vandaag (de dag van uploaden), en het bruto
        // vloeroppervlak als dat uit de agenda-notitie te herleiden viel.
        // Dezelfde regels als bij een productwissel — zie configVoorProduct.
        setProductConfig(
          configVoorProduct(defaultProduct, { m2: grossFloorArea, vandaag: vandaagIso() })
        );
      }

      // Bureau automatisch filteren op de klantnaam uit de agenda-afspraak
      // (het "Klant:"-veld) — anders gewoon de gebruikelijke fallback bij
      // precies één bureau.
      const matchedAgency =
        klant &&
        cfg.agencies.find((ag: MediataskAgency) => {
          const a1 = normalizeForMatch(ag.name);
          const a2 = normalizeForMatch(klant);
          return a1 === a2 || a1.startsWith(a2) || a2.startsWith(a1);
        });
      if (matchedAgency) setAgencyId(matchedAgency.id);
      else if (cfg.agencies.length === 1) setAgencyId(cfg.agencies[0].id);

      // Prioriteit standaard op "no" (normale planning) — "yes" is
      // uitzondering (spoed), dat vinkt de opnemer zelf aan indien nodig.
      const defaultPriority = cfg.priorities.find((p: MediataskPriority) => p.name.toLowerCase() === "no");
      if (defaultPriority) setPriorityId(defaultPriority.id);
      else if (cfg.priorities.length === 1) setPriorityId(cfg.priorities[0].id);
    }
    setConfigLoading(false);

    if (draft) {
      setExistingDraft(draft);
      const mediatask = draft.state?.mediatask as { orderId: number; state: string } | undefined;
      if (mediatask) {
        setResult({ orderId: mediatask.orderId, state: mediatask.state });
      }

      /*
        De keuzes van de vorige keer terugzetten.

        Bewust ná de matching hierboven: wat jij zelf gekozen hebt weegt
        zwaarder dan wat er uit de agendanaam te raden viel. Alleen invullen
        wat er ook echt staat - een leeg bewaard veld mag een geslaagde match
        niet wegdrukken.
      */
      const keuzes = draft.state?.keuzes as
        | {
            agencyId?: string;
            manualAgencyId?: string;
            productId?: number | "";
            manualProductId?: string;
            priorityId?: string;
            manualPriorityId?: string;
            productConfig?: Record<string, string>;
            soortPlattegrond?: "" | "huurpunten" | "commercieel";
          }
        | undefined;
      if (keuzes) {
        if (keuzes.agencyId) setAgencyId(keuzes.agencyId);
        if (keuzes.manualAgencyId) setManualAgencyId(keuzes.manualAgencyId);
        if (keuzes.productId) setProductId(keuzes.productId);
        if (keuzes.manualProductId) setManualProductId(keuzes.manualProductId);
        if (keuzes.priorityId) setPriorityId(keuzes.priorityId);
        if (keuzes.manualPriorityId) setManualPriorityId(keuzes.manualPriorityId);
        if (keuzes.productConfig && Object.keys(keuzes.productConfig).length > 0) {
          setProductConfig(keuzes.productConfig);
        }
        if (keuzes.soortPlattegrond) setSoortPlattegrond(keuzes.soortPlattegrond);
      }
    }

    // Vanaf nu telt wat er op het scherm staat als jouw keuze en mag het
    // opgeslagen worden.
    setKeuzesGeladen(true);
  }

  const selectedProduct = config?.products.find((p) => p.id === productId) ?? null;

  /*
    Soort plattegrond wisselen: het product schuift mee.

    Huurpuntentelling en commercieel gaan als basisproduct, zonder keuze is het
    weer NEN2580. De configuratie gaat via configVoorProduct, zodat wat er al
    staat (oppervlakte, 2D/3D, stijl) blijft en meetsoort en meetdatum alleen
    bij NEN2580 horen.
  */
  function kiesSoortPlattegrond(soort: "huurpunten" | "commercieel") {
    const nieuw = soortPlattegrond === soort ? "" : soort;
    setSoortPlattegrond(nieuw);
    const product = productVoorSoort(config?.products ?? [], nieuw);
    if (!product) return;
    setProductId(product.id);
    setProductConfig((huidig) => {
      // Een huurpuntentelling is altijd 2D. Ga je er weer vanaf, dan hoort die
      // afgedwongen 2D niet te blijven hangen: het veld valt terug op de
      // standaard (3D) in plaats van op wat de schakelaar erin gezet had.
      const basis = { ...huidig };
      if (soortPlattegrond === "huurpunten") delete basis.option;
      return configVoorSoort(
        configVoorProduct(product, { m2: grossFloorAreaHint, vandaag: vandaagIso(), huidig: basis }),
        nieuw
      );
    });
  }
  const soortProductOntbreekt =
    !!soortPlattegrond && !!config?.products.length && !productVoorSoort(config.products, soortPlattegrond);

  const finalProductId = config?.products.length ? productId : manualProductId ? Number(manualProductId) : "";
  const finalPriorityId = config?.priorities.length ? priorityId : manualPriorityId;
  const finalAgencyId = config?.agencies.length ? agencyId : manualAgencyId;
  // Vangnet bij het versturen: wat er ook in de state staat (een bewaarde
  // opname, een productwissel), een huurpuntentelling gaat als 2D weg.
  const finalProductConfig = configVoorSoort(
    selectedProduct
      ? productConfig
      : Object.fromEntries(manualConfigRows.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.value])),
    soortPlattegrond
  );

  async function send() {
    if (!finalProductId || !finalPriorityId || !finalAgencyId || !mtCity || !mtStreet || !mtNumber) return;
    setSending(true);
    setSendError(null);
    try {
      const res = await fetch("/api/mediatask/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          dropboxFolderPath: dropboxFolder?.path ?? null,
          productId: finalProductId,
          priorityId: finalPriorityId,
          agencyId: finalAgencyId,
          productConfiguration: finalProductConfig,
          // Echt indienen bij Mediatask (niet als concept laten staan). Lukt
          // het indienen niet, dan blijft de order als concept bestaan en
          // komt dat als submitError terug — zie hieronder.
          submitNow: true,
          city: mtCity,
          street: mtStreet,
          number: mtNumber,
          postcode: mtPostcode,
          extraPhotoUrls: extraPhotoUrls.split("\n").map((s) => s.trim()).filter(Boolean),
          extraDrawingUrls: extraDrawingUrls.split("\n").map((s) => s.trim()).filter(Boolean),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setSendError(data.error ?? t("nen.order.versturenMislukt"));
        return;
      }
      setResult({ orderId: data.order.id, state: data.order.state });
      // Order staat er wél, alleen het indienen faalde — melden zonder de
      // upload als mislukt te tonen (opnieuw versturen zou dubbelen).
      if (data.submitError) {
        setSendError(t("nen.order.indienenMislukt", { id: data.order.id, fout: data.submitError }));
      }

      // Koppeling bewaren op het bestaande concept (indien er een is), zodat
      // de status hier later terug te vinden is.
      if (existingDraft) {
        await fetch("/api/drafts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: existingDraft.id,
            status: existingDraft.status,
            straatnaam: existingDraft.straatnaam,
            state: {
              ...existingDraft.state,
              mediatask: { orderId: data.order.id, state: data.order.state, submittedAt: Date.now() },
            },
          }),
        }).catch(() => {});
      }
    } catch {
      setSendError(t("nen.order.versturenMislukt"));
    } finally {
      setSending(false);
    }
  }

  /**
   * Maakt de Dropbox-projectmap aan (of hergebruikt een bestaande) op het
   * moment dat de opnemer verder gaat naar de documenten — dus ná de
   * adrescontrole. Eén keer per opname: is de map er al, dan komt hij
   * ongewijzigd terug. Levert null bij een fout, met de melding in
   * folderError, zodat de doorgaan-knop niet stil blijft hangen.
   */
  async function ensureNenFolder(): Promise<DropboxFolder | null> {
    if (dropboxFolder) return dropboxFolder;
    if (!address) return null;
    // Loopt er al een aanvraag, dan die afwachten i.p.v. een tweede sturen.
    // De disabled-knop is hiervoor geen afdoende slot: een dubbeltik op een
    // iPad vuurt beide clicks af vóórdat React de nieuwe state getekend
    // heeft, en dat leverde twee POST's op.
    if (folderInFlight.current) return folderInFlight.current;
    const run = createNenFolder();
    folderInFlight.current = run;
    try {
      return await run;
    } finally {
      folderInFlight.current = null;
    }
  }

  async function createNenFolder(): Promise<DropboxFolder | null> {
    if (!address) return null;
    setFolderBusy(true);
    setFolderError(null);
    try {
      const straatEnNummer = `${address.straatnaam} ${houseNumber(address)}`;
      // Dezelfde adresnotatie als de ClickUp-flow, maar in de aparte
      // "Automatie NEN2580"-hoofdmap (kind: "nen") met het NEN2580-sjabloon
      // als submapstructuur i.p.v. de energielabel-mappen.
      const res = await fetch("/api/dropbox/folder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ woonplaats: address.woonplaatsnaam, straatEnNummer, kind: "nen" }),
        // Normaal tien seconden (straatbeelden erbij). Op een iPad met een
        // weggevallen verbinding gaf fetch nooit antwoord en bleef de knop op
        // "Dropbox-map klaarzetten…" staan; nu volgt een melding en kan
        // opnieuw tikken. De map wordt hergebruikt, dus dat is veilig.
        signal: tijdslimiet(60_000),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.path) {
        setFolderError(data?.error ?? t("nen.map.mislukt"));
        return null;
      }
      setDropboxFolder(data);
      void refreshFileCounts(data);
      return data as DropboxFolder;
    } catch {
      setFolderError(t("nen.map.misluktOpnieuw"));
      return null;
    } finally {
      setFolderBusy(false);
    }
  }

  function renderDropboxCard() {
    return (
      <div className={`dbx-strip${dropboxFolder ? " is-ready" : ""}`}>
        <div className="dbx-strip-top">
          <span className="conn-icon is-dropbox dbx-strip-icon">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="M7 3 2 6.3 7 9.6 2 12.9l5 3.3 5-3.3 5 3.3 5-3.3-5-3.3 5-3.3-5-3.3-5 3.3-5-3.3Zm5 15 5-3.3v2.2L12 20l-5-3.1v-2.2l5 3.3Z"
                fill="currentColor"
              />
            </svg>
          </span>
          {!dropboxFolder && (
            <span className={`dbx-strip-text${dropboxFolder ? "" : " is-wrap"}`}>
              {folderBusy ? (
                <>
                  <span className="spinner" /> {t("nen.map.klaarzetten")}
                </>
              ) : folderError ? (
                <span className="is-warning-row">⚠ {folderError}</span>
              ) : (
                // Geen spinner zolang er niets loopt: de map komt pas bij
                // "Documenten uploaden", en een eeuwig draaiend rondje zou
                // suggereren dat de app vastzit.
                t("nen.map.wachtOpDocumenten")
              )}
            </span>
          )}
          {dropboxFolder && (
            <>
              <span className="dbx-strip-text">
                <span className="dbx-strip-check" aria-hidden="true">✓</span>
                {t("nen.map.aangemaakt")} <span className="dbx-folder-path">{dropboxFolder.path}</span>
              </span>
              {result && (
                <span className="dbx-strip-progress-label" title={t("nen.map.orderTitel", { id: result.orderId })}>
                  <span className="dbx-strip-check" aria-hidden="true">✓</span> {t("nen.map.gelinkt")}
                </span>
              )}
              <button
                type="button"
                className="dbx-strip-refresh"
                onClick={() => refreshFileCounts(dropboxFolder)}
                disabled={filesLoading}
                title={t("nen.map.verversen")}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true" className={filesLoading ? "spin" : undefined}>
                  <path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
              <a href={dropboxFolder.url} target="_blank" rel="noopener noreferrer" className="btn-open-dbx">
                {t("nen.map.openen")}
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M6 4h6v6M12 4 4 12" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </a>
            </>
          )}
        </div>
        {dropboxFolder && (
          <div className="dbx-strip-docs">
            {NEN_DOC_FOLDERS.map((name) => {
              const count = fileCounts?.[name] ?? 0;
              const done = count > 0;
              return (
                <div key={name} className={`dbx-strip-doc-row${done ? " is-done" : ""}`}>
                  {done ? (
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      <path d="M3.5 8.5 6.5 11.5 12.5 4.5" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  ) : (
                    <span className="dbx-strip-doc-empty" aria-hidden="true" />
                  )}
                  <span className="dbx-strip-doc-label">{name}</span>
                  <span className="dbx-strip-doc-status">
                    {filesLoading ? "…" : t(count === 1 ? "nen.bestanden.een" : "nen.bestanden.meer", { n: count })}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // Mediatask kent twee prioriteiten: "no" (normale planning) en "yes"
  // (spoed). Wisselen kon alleen via "Aanpassen" in de ordersectie; de
  // schakelaar in "Klopt dit?" doet het met één tik, vlak voordat de order
  // wordt aangemaakt. Zonder beide waarden (andere inrichting bij Mediatask)
  // blijft het bij de gewone keuzelijst.
  const spoedKeuze = (() => {
    const ja = config?.priorities.find((p) => p.name.toLowerCase() === "yes");
    const nee = config?.priorities.find((p) => p.name.toLowerCase() === "no");
    return ja && nee ? { ja: ja.id, nee: nee.id } : null;
  })();

  // Is er (automatisch of handmatig) een makelaar gekozen? Bepaalt de rode
  // waarschuwing in de adreskaart én of de bevestigingspop-up door mag naar
  // de documentenpagina.
  const agencyChosen = !!(config?.agencies.length ? agencyId : manualAgencyId);

  // Overzicht van alle al ingevulde Mediatask-ordergegevens (m.u.v. de
  // foto/tekening-URL's), als vinklijst onder het adres — zodat in één oogopslag
  // zichtbaar is wat er al is voorgevuld, zonder eerst de sectie open te klappen.
  function renderMediataskSummary({ zonderPrio = false }: { zonderPrio?: boolean } = {}) {
    const items: { label: string; value: string }[] = [];

    const productLabel = selectedProduct?.full_name ?? (manualProductId || null);
    if (productLabel) items.push({ label: t("nen.samenvatting.product"), value: productLabel });

    const agencyLabel = config?.agencies.find((a) => a.id === agencyId)?.name ?? (manualAgencyId || null);
    if (agencyLabel) items.push({ label: t("nen.samenvatting.makelaar"), value: agencyLabel });

    const priorityLabel = config?.priorities.find((p) => p.id === priorityId)?.name ?? (manualPriorityId || null);
    if (priorityLabel && !(zonderPrio && spoedKeuze)) items.push({ label: t("nen.samenvatting.prioriteit"), value: priorityLabel });

    for (const [key, value] of Object.entries(finalProductConfig)) {
      if (!value) continue;
      items.push({ label: mediataskFieldLabel(key, t), value });
    }

    // Ontbrekende makelaar prominent rood bovenaan — dit is het enige veld
    // dat de flow echt blokkeert, dus dat mag niet stilletjes ontbreken.
    const missingAgency = !configLoading && !agencyChosen;

    if (items.length === 0 && !missingAgency) return null;

    return (
      <div className="dbx-strip-docs">
        {missingAgency && (
          <div className="dbx-strip-doc-row is-warning-row">
            <span aria-hidden="true">⚠</span>
            <span className="dbx-strip-doc-label">{t("nen.samenvatting.makelaar")}</span>
            <span className="dbx-strip-doc-status">{t("nen.samenvatting.nogNietGekozen")}</span>
          </div>
        )}
        {items.map((it) => (
          <div key={it.label} className="dbx-strip-doc-row is-done">
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M3.5 8.5 6.5 11.5 12.5 4.5" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span className="dbx-strip-doc-label">{it.label}</span>
            <span className="dbx-strip-doc-status">{it.value}</span>
          </div>
        ))}
      </div>
    );
  }

  function renderPinnedHead(topline: ReactNode) {
    return (
      <>
        <div className="pinned-head" ref={pinnedHeadRef}>
          {topline}
          {renderDropboxCard()}
        </div>
        <div className="pinned-head-spacer" style={{ height: pinnedHeadHeight }} />
      </>
    );
  }

  // Klapt de Mediatask-ordersectie open (staat standaard dicht, de vinklijst
  // in de adreskaart is al genoeg) en scrolt ernaartoe zodat hij ook echt in
  // beeld komt.
  function goToMediataskSection() {
    setShowMediataskForm(true);
    requestAnimationFrame(() => {
      document.getElementById("mediatask-order-section")?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  /**
   * "Ja, klopt" in de bevestigingspop-up: map klaarzetten, de order alvast
   * als concept bij Mediatask aanmaken, en dan door naar de documenten.
   *
   * De order ontstond vroeger pas bij het afronden. Nu hij er meteen is, kan
   * elke scan die bij Dropbox binnenkomt op de achtergrond direct door naar
   * Mediatask — bij het afronden hangt hij er dan al. Lukt het aanmaken hier
   * niet, dan gaat de flow gewoon door zonder ordernummer en ontstaat de
   * order alsnog bij het afronden, zoals voorheen.
   */
  async function bevestigEnDoor(negeerFout = false) {
    // Normaal staat de map er al (aangemaakt bij "Documenten uploaden"); is
    // dat toen mislukt, dan hier nog één poging i.p.v. stil niets doen.
    const folder = await ensureNenFolder();
    if (!folder) return;

    // Al een order voor dit adres (bv. uit een eerdere sessie)? Die
    // hergebruiken — een tweede aanmaak zou een dubbele order opleveren.
    let orderId = result?.orderId ?? null;
    if (!orderId && finalProductId && finalPriorityId && finalAgencyId) {
      setOrderSetup("bezig");
      try {
        const res = await fetch("/api/mediatask/orders", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            draftOnly: true,
            dropboxFolderPath: folder.path,
            productId: Number(finalProductId),
            priorityId: finalPriorityId,
            agencyId: finalAgencyId,
            productConfiguration: finalProductConfig,
            city: mtCity,
            street: mtStreet,
            number: mtNumber,
            postcode: mtPostcode,
          }),
        });
        const data = await res.json();
        if (res.ok) {
          orderId = data.order.id as number;
          setResult({ orderId, state: data.order.state });
          setOrderSetup("idle");
          setOrderSetupFout(null);
          if (existingDraft) koppelOrderAanConcept(existingDraft, orderId, data.order.state);
        } else {
          setOrderSetup("fout");
          setOrderSetupFout(data.error ?? t("nen.order.foutcode", { status: res.status }));
          // Hier stoppen in plaats van doorlopen. Zonder order gaan de scans
          // tijdens de opname niet mee, en loopt het afronden straks op
          // dezelfde fout vast — maar dan sta je bij de klant in huis.
          if (!negeerFout) return;
        }
      } catch (err) {
        setOrderSetup("fout");
        setOrderSetupFout(
          err instanceof Error ? err.message : t("nen.order.nietBereikbaar")
        );
        if (!negeerFout) return;
      }
    }

    setShowAgencyConfirm(false);
    const addrTekst = `${address?.straatnaam ?? ""} ${address ? houseNumber(address) : ""}`.trim();
    const params = new URLSearchParams();
    params.set("path", folder.path);
    params.set("dropboxUrl", folder.url);
    params.set("addr", addrTekst);
    if (finalProductId) params.set("productId", String(finalProductId));
    if (finalPriorityId) params.set("priorityId", finalPriorityId);
    if (finalAgencyId) params.set("agencyId", finalAgencyId);
    params.set("config", JSON.stringify(finalProductConfig));
    params.set("city", mtCity);
    params.set("street", mtStreet);
    params.set("number", mtNumber);
    params.set("postcode", mtPostcode);
    // Het ordernummer mee: daarmee stuurt de documentenpagina elke geslaagde
    // Dropbox-upload uit Optimized direct door als puntenwolk.
    if (orderId) params.set("orderId", String(orderId));
    // Het concept meegeven, zodat de documentenpagina 'm na een
    // geslaagde order kan afsluiten — anders blijft het adres
    // eeuwig als openstaande opname in beeld staan.
    if (existingDraft) params.set("draft", existingDraft.id);
    router.push(`/nen/documenten?${params.toString()}`);
  }

  async function refreshStatus() {
    if (!result) return;
    setStatusRefreshing(true);
    try {
      const res = await fetch(`/api/mediatask/orders/${result.orderId}`, { cache: "no-store" });
      const data = await res.json();
      if (res.ok) setResult({ orderId: result.orderId, state: data.order.state });
    } finally {
      setStatusRefreshing(false);
    }
  }

  return (
    <>
      <header className="topline">
        <span className="eyebrow">{t("nen.titel")}</span>
      </header>

      {!address && !loadingAddress && (
        <div className="addr-grid">
          <section className="addr-find" aria-label={t("nen.zoek.label")}>
            <h1>{t("nen.titel")}</h1>

            <button className="btn btn-primary btn-block" onClick={startNearbySearch} disabled={locating}>
              {locating && <span className="spinner on-accent" />}
              <span>{locating ? t("nen.locatie.ophalenBezig") : t("nen.locatie.ophalen")}</span>
            </button>

            {locationError && <p className="note" style={{ color: "var(--bad)" }}>{locationError}</p>}

            <div className="search">
              <svg width="18" height="18" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <circle cx="7" cy="7" r="4.6" stroke="currentColor" strokeWidth="1.6" />
                <path d="M10.6 10.6 14 14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
              <input
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setAddress(null);
                  setShowManualSearch(true);
                }}
                placeholder={t("nen.zoek.placeholder")}
                aria-label={t("nen.zoek.ariaLabel")}
              />
            </div>
            {searching && <p className="note">{t("nen.zoek.bezig")}</p>}

            {nearby && nearby.length === 0 && <p className="note">{t("nen.zoek.geenInBuurt")}</p>}

            {((nearby && nearby.length > 0) || (showManualSearch && suggestions.length > 0)) && (
              <div>
                <div className="list-head">
                  <span className="eyebrow">
                    {showManualSearch && suggestions.length > 0 ? t("nen.zoek.resultaten") : t("nen.zoek.dichtstbij")}
                  </span>
                </div>
                <ul className="rows">
                  {(showManualSearch && suggestions.length > 0
                    ? suggestions.map((a) => ({ ...a, distanceMeters: null as number | null }))
                    : (nearby ?? []).map((a) => ({ ...a, distanceMeters: a.distanceMeters as number | null }))
                  ).map((a) => (
                    <li key={a.id}>
                      <button className="row" onClick={() => selectAddress(a)}>
                        <span className="row-main">
                          <span className="row-street">{a.label}</span>
                        </span>
                        {a.distanceMeters !== null && (
                          <span className="row-dist">
                            {a.distanceMeters < 1000 ? `${a.distanceMeters} m` : `${(a.distanceMeters / 1000).toFixed(1)} km`}
                          </span>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <TodayAppointments onPick={pickFromAppointment} context="nen" onUseLocation={startNearbySearch} />
          </section>

          <section className="addr-detail" aria-label={t("nen.pand.label")}>
            <div className="placeholder">
              <span className="placeholder-mark">
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <path d="M12 21s7-5.7 7-11a7 7 0 1 0-14 0c0 5.3 7 11 7 11Z" stroke="currentColor" strokeWidth="1.6" />
                  <circle cx="12" cy="10" r="2.6" stroke="currentColor" strokeWidth="1.6" />
                </svg>
              </span>
              <p>{t("nen.pand.uitleg")}</p>
            </div>
          </section>
        </div>
      )}

      {loadingAddress && (
        <div className="pad" style={{ background: "var(--paper)", border: "1px solid var(--rule)", borderRadius: "var(--r)" }}>
          <div className="banner" style={{ background: "var(--inset)" }}>
            <span className="spinner" />
            <span>{t("nen.bag.ophalen")}</span>
          </div>
        </div>
      )}

      {address && !loadingAddress && (
        <>
          {renderPinnedHead(
            <div className="topline">
              <button className="btn-back" onClick={resetAll}>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M10 12.5 5.5 8 10 3.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                {t("nen.adres.ander")}
              </button>
              <h2 style={{ fontSize: 17 }}>
                {address.straatnaam} {houseNumber(address)}
              </h2>
            </div>
          )}

        <div className="pad" style={{ background: "var(--paper)", border: "1px solid var(--rule)", borderRadius: "var(--r)" }}>
          <span className="eyebrow">{t("nen.adres.controleer")}</span>
          <div className="card">
            {editingAddr ? (
              <div className="addr-edit">
                <div className="addr-edit-row">
                  <div className="field">
                    <label htmlFor="f-huisnr">{t("nen.adres.huisnummer")}</label>
                    <input id="f-huisnr" className="control" inputMode="numeric" value={addrHuisnummer} onChange={(e) => setAddrHuisnummer(e.target.value)} />
                  </div>
                  <div className="field">
                    <label htmlFor="f-huisletter">{t("nen.adres.letter")}</label>
                    <input id="f-huisletter" className="control" value={addrHuisletter} onChange={(e) => setAddrHuisletter(e.target.value)} />
                  </div>
                  <div className="field">
                    <label htmlFor="f-toevoeging">{t("nen.adres.toevoeging")}</label>
                    <input id="f-toevoeging" className="control" value={addrToevoeging} onChange={(e) => setAddrToevoeging(e.target.value)} />
                  </div>
                </div>
                <div className="addr-edit-row">
                  <div className="field is-wide">
                    <label htmlFor="f-postcode">{t("nen.adres.postcode")}</label>
                    <input id="f-postcode" className="control" value={addrPostcode} onChange={(e) => setAddrPostcode(e.target.value)} />
                  </div>
                </div>
                <div className="addr-edit-actions">
                  <button className="btn btn-quiet" onClick={() => setEditingAddr(false)}>
                    {t("nen.annuleren")}
                  </button>
                  <button className="btn btn-primary" onClick={saveAddressEdit}>
                    {t("nen.opslaan")}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="card-head">
                  <div className="card-head-row">
                    <div>
                      <h2>
                        {address.straatnaam} {houseNumber(address)}
                      </h2>
                      <p>
                        {address.postcode} {address.woonplaatsnaam}
                      </p>
                    </div>
                    <button className="btn-edit-addr" onClick={startEditingAddress}>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                        <path d="M4 16.5V20h3.5L18.4 9.1a1.5 1.5 0 0 0 0-2.1l-1.4-1.4a1.5 1.5 0 0 0-2.1 0L4 16.5Z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
                      </svg>
                      {t("nen.aanpassen")}
                    </button>
                  </div>
                  {configLoading && !renderMediataskSummary() && (
                    <div className="card-mediatask-summary">
                      <span className="note" style={{ padding: 0, display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <span className="spinner" /> {t("nen.mediatask.gegevensOphalen")}
                      </span>
                    </div>
                  )}
                  {renderMediataskSummary() && (
                    <div className="card-mediatask-summary">
                      {renderMediataskSummary()}
                      <button type="button" className="btn-edit-addr" onClick={goToMediataskSection}>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                          <path d="M4 16.5V20h3.5L18.4 9.1a1.5 1.5 0 0 0 0-2.1l-1.4-1.4a1.5 1.5 0 0 0-2.1 0L4 16.5Z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
                        </svg>
                        {t("nen.aanpassen")}
                      </button>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>

          <div className="section">
            <div className="section-head">
              <h2>{t("nen.soortPlattegrond.titel")}</h2>
            </div>
            <div className="section-body" style={{ gridTemplateColumns: "1fr" }}>
              <button
                type="button"
                className={`garage-toggle${soortPlattegrond === "huurpunten" ? " is-on" : ""}`}
                aria-pressed={soortPlattegrond === "huurpunten"}
                onClick={() => kiesSoortPlattegrond("huurpunten")}
              >
                <span className="garage-toggle-icon" aria-hidden="true">
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 10.5 12 4l9 6.5V20H3z" />
                    <path d="M9 20v-6h6v6" />
                  </svg>
                </span>
                <span className="garage-toggle-text">
                  <strong>{t("nen.soortPlattegrond.huurpunten")}</strong>
                  <span>{t("nen.soortPlattegrond.huurpuntenUitleg")}</span>
                </span>
                <span className="garage-switch" aria-hidden="true" />
              </button>
              <button
                type="button"
                className={`garage-toggle${soortPlattegrond === "commercieel" ? " is-on" : ""}`}
                aria-pressed={soortPlattegrond === "commercieel"}
                onClick={() => kiesSoortPlattegrond("commercieel")}
              >
                <span className="garage-toggle-icon" aria-hidden="true">
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M4 21V5l8-2v18" />
                    <path d="M12 9h8v12" />
                    <path d="M3 21h18" />
                    <path d="M7 8h2M7 12h2M7 16h2M15 13h2M15 17h2" />
                  </svg>
                </span>
                <span className="garage-toggle-text">
                  <strong>{t("nen.soortPlattegrond.commercieel")}</strong>
                  <span>{t("nen.soortPlattegrond.commercieelUitleg")}</span>
                </span>
                <span className="garage-switch" aria-hidden="true" />
              </button>
              {soortProductOntbreekt && (
                <p className="note" style={{ padding: 0, color: "var(--bad)", fontWeight: 600 }}>
                  {t("nen.soortPlattegrond.productOntbreekt")}
                </p>
              )}
            </div>
          </div>

          <div className="section">
            <div className="section-head">
              <h2>{t("nen.documenten.titel")}</h2>
              <button
                type="button"
                className="btn btn-primary"
                disabled={configLoading || folderBusy}
                onClick={async () => {
                  // Hier is het adres gecontroleerd (de adreskaart met
                  // "Aanpassen" staat er direct boven), dus nu mag de map
                  // aangemaakt worden — en niet eerder.
                  if (!(await ensureNenFolder())) return;
                  setShowAgencyConfirm(true);
                }}
              >
                {configLoading
                  ? t("nen.mediatask.gegevensLaden")
                  : folderBusy
                    ? t("nen.map.klaarzetten")
                    : t("nen.volgendeStap")}
              </button>
            </div>
          </div>

          {showMediataskForm && (
          <div className="section" id="mediatask-order-section">
            <div className="section-head">
              <h2>{t("nen.order.sectie")}</h2>
              <button type="button" className="btn-refresh" onClick={() => setShowMediataskForm(false)}>
                {t("nen.verbergen")}
              </button>
            </div>
            <div className="section-body">
              {configLoading && <p className="note">{t("nen.mediatask.configOphalen")}</p>}
              {configError && (
                <p className="note" style={{ padding: 0, margin: 0 }}>
                  ⚠ {t("nen.mediatask.nietGekoppeld", { fout: configError })}
                </p>
              )}

              {!result && (
                <>
                  <div className="field is-wide">
                    <label htmlFor="mt-product">{t("nen.samenvatting.product")}</label>
                    {config?.products.length ? (
                      <select
                        id="mt-product"
                        className={`control${productId ? " is-filled" : ""}`}
                        value={productId}
                        onChange={(e) => {
                          const nieuwId = Number(e.target.value);
                          setProductId(nieuwId);
                          /*
                            Niet legen maar opnieuw vullen.

                            Legen leek logisch — de velden van "basis" zijn niet
                            die van NEN2580 — maar niets vulde ze daarna nog:
                            de standaarden werden alleen bij het laden gezet, en
                            alleen voor het NEN-product. Wie op basis overstapte
                            hield een lege configuratie over, en daar liep het
                            aanmaken van de order op stuk.
                          */
                          setProductConfig((huidig) =>
                            configVoorProduct(
                              config?.products.find((p) => p.id === nieuwId) ?? null,
                              {
                                // Zelfde bron als bij het openen: de BAG wint,
                                // de agenda-notitie is de terugval.
                                m2: address?.oppervlakte ?? grossFloorAreaHint,
                                vandaag: vandaagIso(),
                                huidig,
                              }
                            )
                          );
                        }}
                      >
                        <option value="">{t("nen.kies")}</option>
                        {config.products.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.full_name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        id="mt-product"
                        className="control"
                        placeholder={t("nen.order.productPlaceholder")}
                        inputMode="numeric"
                        value={manualProductId}
                        onChange={(e) => setManualProductId(e.target.value)}
                      />
                    )}
                  </div>

                  {selectedProduct ? (
                    selectedProduct.configuration.map((c) => (
                      <div className="field" key={c.name}>
                        <label htmlFor={`mt-cfg-${c.name}`}>{mediataskFieldLabel(c.name, t)}</label>
                        {c.type === "select" ? (
                          <select
                            id={`mt-cfg-${c.name}`}
                            className={`control${finalProductConfig[c.name] ? " is-filled" : ""}`}
                            value={finalProductConfig[c.name] ?? ""}
                            // Bij een huurpuntentelling ligt 2D vast; een keuze
                            // die toch niet meetelt hoort niet aanklikbaar te zijn.
                            disabled={c.name === "option" && soortPlattegrond === "huurpunten"}
                            onChange={(e) => setProductConfig((v) => ({ ...v, [c.name]: e.target.value }))}
                          >
                            <option value="">{t("nen.kies")}</option>
                            {c.values?.map((v) => (
                              <option key={v} value={v}>
                                {v}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            id={`mt-cfg-${c.name}`}
                            className={`control${productConfig[c.name] ? " is-filled" : ""}`}
                            type={c.type === "number" ? "number" : c.type === "date" ? "date" : "text"}
                            value={productConfig[c.name] ?? ""}
                            onChange={(e) => setProductConfig((v) => ({ ...v, [c.name]: e.target.value }))}
                          />
                        )}
                      </div>
                    ))
                  ) : (
                    <div className="field is-wide">
                      <label>{t("nen.order.productconfig")}</label>
                      <div className="draft-list">
                        {manualConfigRows.map((row, i) => (
                          <div key={i} className="addr-edit-row" style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: 8 }}>
                            <input
                              className="control"
                              placeholder={t("nen.order.veldnaam")}
                              value={row.key}
                              onChange={(e) =>
                                setManualConfigRows((rows) => rows.map((r, j) => (j === i ? { ...r, key: e.target.value } : r)))
                              }
                            />
                            <input
                              className="control"
                              placeholder={t("nen.order.waarde")}
                              value={row.value}
                              onChange={(e) =>
                                setManualConfigRows((rows) => rows.map((r, j) => (j === i ? { ...r, value: e.target.value } : r)))
                              }
                            />
                            <button
                              type="button"
                              className="btn-text"
                              onClick={() => setManualConfigRows((rows) => rows.filter((_, j) => j !== i))}
                            >
                              ✕
                            </button>
                          </div>
                        ))}
                        <button
                          type="button"
                          className="btn-text"
                          onClick={() => setManualConfigRows((rows) => [...rows, { key: "", value: "" }])}
                        >
                          {t("nen.order.veldToevoegen")}
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="field">
                    <label htmlFor="mt-agency">
                      {t("nen.samenvatting.makelaar")}
                      {klantHint && agencyId && <span className="field-year-tag">{t("nen.order.viaAgenda", { klant: klantHint })}</span>}
                    </label>
                    {config?.agencies.length ? (
                      config.agencies.length > 1 ? (
                        <select
                          id="mt-agency"
                          className={`control${agencyId ? " is-filled" : ""}`}
                          value={agencyId}
                          onChange={(e) => setAgencyId(e.target.value)}
                        >
                          <option value="">{t("nen.kies")}</option>
                          {config.agencies.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.name}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <p className="note" style={{ padding: 0, margin: 0 }}>{t("nen.order.automatischGekozen", { naam: config.agencies[0].name })}</p>
                      )
                    ) : (
                      <input
                        id="mt-agency"
                        className="control"
                        placeholder={t("nen.order.makelaarPlaceholder")}
                        value={manualAgencyId}
                        onChange={(e) => setManualAgencyId(e.target.value)}
                      />
                    )}
                  </div>

                  <div className="field">
                    <label htmlFor="mt-priority">{t("nen.samenvatting.prioriteit")}</label>
                    {config?.priorities.length ? (
                      config.priorities.length > 1 ? (
                        <select
                          id="mt-priority"
                          className={`control${priorityId ? " is-filled" : ""}`}
                          value={priorityId}
                          onChange={(e) => setPriorityId(e.target.value)}
                        >
                          <option value="">{t("nen.kies")}</option>
                          {config.priorities.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <p className="note" style={{ padding: 0, margin: 0 }}>{t("nen.order.automatischGekozen", { naam: config.priorities[0].name })}</p>
                      )
                    ) : (
                      <input
                        id="mt-priority"
                        className="control"
                        placeholder={t("nen.order.prioriteitPlaceholder")}
                        value={manualPriorityId}
                        onChange={(e) => setManualPriorityId(e.target.value)}
                      />
                    )}
                  </div>

                  <div className="field is-wide">
                    <label htmlFor="mt-extra-photos">{t("nen.order.extraFotos")}</label>
                    <textarea
                      id="mt-extra-photos"
                      className="control"
                      rows={2}
                      placeholder="https://…"
                      value={extraPhotoUrls}
                      onChange={(e) => setExtraPhotoUrls(e.target.value)}
                    />
                  </div>
                  <div className="field is-wide">
                    <label htmlFor="mt-extra-drawings">{t("nen.order.extraTekeningen")}</label>
                    <textarea
                      id="mt-extra-drawings"
                      className="control"
                      rows={2}
                      placeholder="https://…"
                      value={extraDrawingUrls}
                      onChange={(e) => setExtraDrawingUrls(e.target.value)}
                    />
                  </div>

                  <div className="field is-wide" style={{ gap: 12 }}>
                    {sendError && <p className="conn-err">{sendError}</p>}
                    <button
                      className="btn btn-primary btn-block"
                      disabled={sending || !finalProductId || !finalPriorityId || !finalAgencyId}
                      onClick={send}
                    >
                      {sending ? t("nen.bezig") : t("nen.order.versturen")}
                    </button>
                  </div>
                </>
              )}

              {result && (
                <>
                  <div className="banner is-ok">
                    {t("nen.order.status", { id: result.orderId, status: result.state })}
                  </div>
                  <button className="btn-refresh" onClick={refreshStatus} disabled={statusRefreshing}>
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true" className={statusRefreshing ? "spin" : undefined}>
                      <path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    {statusRefreshing ? t("nen.order.statusVerversenBezig") : t("nen.order.statusVerversen")}
                  </button>
                </>
              )}
            </div>
          </div>
          )}
        </div>
        </>
      )}

      {showAgencyConfirm && (
        <div
          className="compass-overlay"
          onClick={() => {
            setShowAgencyConfirm(false);
            setAgencyEditMode(false);
          }}
        >
          <div
            className={`compass-modal${!agencyChosen ? " is-invalid" : ""}`}
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-label={t("nen.bevestig.aria")}
          >
            <div className="compass-modal-head">
              <h3>{!agencyChosen ? t("nen.bevestig.kiesMakelaar") : agencyEditMode ? t("nen.bevestig.makelaarAanpassen") : t("nen.bevestig.kloptDit")}</h3>
              <button
                className="compass-close"
                onClick={() => {
                  setShowAgencyConfirm(false);
                  setAgencyEditMode(false);
                }}
                aria-label={t("nen.bevestig.sluiten")}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                </svg>
              </button>
            </div>

            {agencyChosen && !agencyEditMode && renderMediataskSummary({ zonderPrio: true })}

            {agencyChosen && !agencyEditMode && spoedKeuze && (
              // Een bestaande order houdt zijn prioriteit: deze app past die
              // nergens aan, dus de schakelaar mag dan niets beloven.
              <label className={`prio-schakel${priorityId === spoedKeuze.ja ? " is-aan" : ""}${result ? " is-vast" : ""}`}>
                <span className="prio-tekst">
                  <b>{t("nen.bevestig.spoed")}</b>
                  <span>
                    {result
                      ? t("nen.bevestig.spoedVast", { id: result.orderId })
                      : priorityId === spoedKeuze.ja
                        ? t("nen.bevestig.spoedAan")
                        : t("nen.bevestig.spoedUit")}
                  </span>
                </span>
                <input
                  type="checkbox"
                  role="switch"
                  className="prio-switch"
                  checked={priorityId === spoedKeuze.ja}
                  disabled={!!result || orderSetup === "bezig"}
                  onChange={(e) => setPriorityId(e.target.checked ? spoedKeuze.ja : spoedKeuze.nee)}
                />
              </label>
            )}

            {agencyEditMode || !agencyChosen ? (
              <>
                {!agencyChosen && (
                  <p style={{ margin: "0 0 14px", fontSize: 14.5, fontWeight: 600, color: "var(--bad)" }}>
                    ⚠ {t("nen.bevestig.geenMakelaar")}
                  </p>
                )}
                <div className="field is-wide" style={{ margin: "4px 0 20px" }}>
                  <label htmlFor="mt-agency-modal">{t("nen.samenvatting.makelaar")}</label>
                  {config?.agencies.length ? (
                    <select
                      id="mt-agency-modal"
                      className={`control${agencyId ? " is-filled" : ""}`}
                      value={agencyId}
                      onChange={(e) => setAgencyId(e.target.value)}
                    >
                      <option value="">{t("nen.kies")}</option>
                      {config.agencies.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id="mt-agency-modal"
                      className="control"
                      placeholder={t("nen.order.makelaarPlaceholder")}
                      value={manualAgencyId}
                      onChange={(e) => setManualAgencyId(e.target.value)}
                    />
                  )}
                </div>
                {agencyChosen ? (
                  <button type="button" className="btn btn-primary btn-block" onClick={() => setAgencyEditMode(false)}>
                    {t("nen.opslaan")}
                  </button>
                ) : (
                  // Bewust zichtbaar maar geblokkeerd: zonder makelaar kan er
                  // niet doorgeklikt worden naar de documentenpagina.
                  <button type="button" className="btn btn-primary btn-block" disabled>
                    {t("nen.bevestig.jaKlopt")}
                  </button>
                )}
              </>
            ) : (
              <>
                <p style={{ margin: "16px 0 20px", fontSize: 15, fontWeight: 600 }}>
                  {t("nen.bevestig.vraagVoor")}{" "}
                  <span style={{ color: "var(--accent-text)" }}>
                    {config?.agencies.find((a) => a.id === agencyId)?.name || manualAgencyId}
                  </span>
                  {t("nen.bevestig.vraagNa")}
                </p>

                {/* Terwijl de concept-order naar Mediatask gaat is er niets te
                    kiezen: dan de knoppen vervangen door wat er gebeurt, zodat
                    zichtbaar is dat de order nu al aangemaakt wordt. */}
                {orderSetup === "bezig" ? (
                  <div className="banner" style={{ background: "var(--inset)" }}>
                    <span className="spinner" />
                    <span>{t("nen.bevestig.orderAanmaken")}</span>
                  </div>
                ) : (
                  <>
                    {result && (
                      <p className="note" style={{ padding: 0, margin: "0 0 12px" }}>
                        ✓ {t("nen.bevestig.orderKlaar", { id: result.orderId })}
                      </p>
                    )}
                    {orderSetup === "fout" && (
                      <div className="banner is-bad" style={{ marginBottom: 12, alignItems: "flex-start" }}>
                        <span>
                          <b>{t("nen.bevestig.orderMislukt")}</b>
                          <br />
                          {orderSetupFout}
                          <br />
                          {t("nen.bevestig.orderMisluktUitleg")}
                        </span>
                      </div>
                    )}
                    <div style={{ display: "flex", gap: 10 }}>
                      <button type="button" className="btn btn-quiet" style={{ flex: 1 }} onClick={() => setAgencyEditMode(true)}>
                        {t("nen.aanpassen")}
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary"
                        style={{ flex: 1 }}
                        onClick={() => void bevestigEnDoor(orderSetup === "fout")}
                      >
                        {orderSetup === "fout" ? t("nen.bevestig.tochDoorgaan") : t("nen.bevestig.jaKlopt")}
                      </button>
                    </div>
                  </>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}
