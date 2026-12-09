import { getOptionalRedis } from "@/lib/redis";
import { isMaandMap } from "@/lib/archief-maand";
import { fetchProjectPhotos } from "@/lib/streetview";
import { BIJLAGE_G_BESTANDSNAAM, bijlageGInhoud } from "@/lib/bijlage-g-sjabloon";
import { mapnaamPastBijAdres, parseProjectFolderName } from "@/lib/projectmap-match";

const DROPBOX_TOKEN_URL = "https://api.dropboxapi.com/oauth2/token";
const REFRESH_TOKEN_KEY = "dropbox:refresh_token";
export const DROPBOX_API_BASE = "https://api.dropboxapi.com/2";
const DROPBOX_CONTENT_BASE = "https://content.dropboxapi.com/2";

export interface DropboxTokens {
  accessToken: string;
  refreshToken: string | null;
}

export interface DropboxAccount {
  accountId: string;
  email: string;
  name: string;
}

// HTTP-headers mogen alleen ISO-8859-1 bevatten — een bestandsnaam met een
// niet-ASCII teken (ë, ü, "…) in Dropbox-API-Arg laat fetch/undici crashen
// met "The string did not match the expected pattern." Dropbox schrijft zelf
// voor om zulke tekens in de header-waarde te escapen als \uXXXX i.p.v. ze
// letterlijk mee te sturen.
export function safeHeaderJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[-￿]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")
  );
}

export class DropboxApiError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
    this.name = "DropboxApiError";
  }
}

export async function exchangeCodeForTokens(
  clientId: string,
  clientSecret: string,
  code: string,
  redirectUri: string
): Promise<DropboxTokens> {
  const res = await fetch(DROPBOX_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new DropboxApiError(
      res.status,
      `Dropbox token exchange failed: ${res.status} ${body}`
    );
  }

  const data = (await res.json()) as {
    access_token: string;
    refresh_token?: string;
  };

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? null,
  };
}

export async function refreshAccessToken(
  clientId: string,
  clientSecret: string,
  refreshToken: string
): Promise<{ accessToken: string; geldigSeconden: number }> {
  const res = await fetch(DROPBOX_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new DropboxApiError(
      res.status,
      `Dropbox token refresh failed: ${res.status} ${body}`
    );
  }

  const data = (await res.json()) as { access_token: string; expires_in?: number };
  // Dropbox geeft er zelf een geldigheidsduur bij (in de praktijk vier uur).
  // Ontbreekt die, dan houden we een uur aan: te kort is hooguit een extra
  // rondje, te lang is een token dat halverwege een upload ongeldig wordt.
  return { accessToken: data.access_token, geldigSeconden: data.expires_in ?? 3600 };
}

/**
 * Slaat het refresh-token op in Redis zodra iemand op "Inloggen met Dropbox"
 * klikt, zodat de koppeling meteen werkt voor het hele team — geen
 * handmatige env var meer nodig. DROPBOX_REFRESH_TOKEN blijft als terugval
 * werken voor installaties die het op de oude manier hebben ingesteld.
 */
export async function storeRefreshToken(refreshToken: string): Promise<void> {
  const redis = getOptionalRedis();
  if (redis) await redis.set(REFRESH_TOKEN_KEY, refreshToken);
  // Pas hierna weggooien: een nieuw refresh-token kan bij een ander account
  // horen, en het bewaarde toegangstoken slaat dan nergens meer op. In deze
  // volgorde gebruikt een aanvraag die er net tussendoor komt sowieso het
  // nieuwe refresh-token.
  await vergeetToegangstoken();
}

async function storedRefreshToken(): Promise<string | null> {
  const redis = getOptionalRedis();
  if (!redis) return null;
  return redis.get(REFRESH_TOKEN_KEY);
}

/**
 * Leest het gedeelde Dropbox-token — eerst uit Redis (via de inlogknop
 * gezet), anders uit DROPBOX_REFRESH_TOKEN in de omgeving. Zelfde patroon
 * als ClickUp: één keer opgezet, werkt daarna voor het hele team zonder dat
 * iedereen apart hoeft in te loggen.
 */
export async function requireDropboxConfig(): Promise<{
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}> {
  const clientId = process.env.DROPBOX_CLIENT_ID;
  const clientSecret = process.env.DROPBOX_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error("DROPBOX_CLIENT_ID / DROPBOX_CLIENT_SECRET zijn niet ingesteld");
  }
  const refreshToken = (await storedRefreshToken()) ?? process.env.DROPBOX_REFRESH_TOKEN;
  if (!refreshToken) {
    throw new Error("Dropbox is nog niet gekoppeld. Klik op 'Inloggen met Dropbox' op de Koppelingen-pagina.");
  }
  return { clientId, clientSecret, refreshToken };
}

/**
 * Het toegangstoken, bewaard tot vlak voor het verloopt.
 *
 * Zonder deze cache deed élke Dropbox-aanroep er eerst een volledige
 * OAuth-ronde overheen. Bij het uploaden van een fotoserie is dat het zwaarst:
 * per foto een tokenrefresh plus een uploadlink vóórdat er één byte omhoog
 * gaat, en bij de chunked serverroute zelfs een refresh per blok van 4MB. Dat
 * kost niet alleen tijd — een burst van twaalf tegelijk is precies waar
 * Dropbox met 429 op antwoordt, en dan valt de upload terug op een weg die
 * nóg meer tokens vraagt.
 *
 * Twee lagen. In het geheugen van deze instantie, want binnen één aanroep van
 * de serverless functie is dat de snelste weg. En in Redis, omdat elke
 * aanroep op een andere instantie kan landen: zonder die tweede laag begint
 * iedere koude start weer met een refresh.
 */
const TOKEN_KEY = "dropbox:access_token";
/** Marge: een token dat tijdens een lange upload verloopt is erger dan een
    ronde extra. */
const TOKEN_MARGE_MS = 10 * 60 * 1000;

interface BewaardToken {
  token: string;
  /** Tijdstip (ms) waarop we 'm niet meer gebruiken. */
  verlooptOp: number;
}

let tokenInGeheugen: BewaardToken | null = null;
/** Loopt er al een refresh, dan wachten de anderen daarop: twaalf gelijktijdige
    uploads horen samen één token op te halen, niet twaalf. */
let tokenOnderweg: Promise<string> | null = null;

async function vergeetToegangstoken(): Promise<void> {
  tokenInGeheugen = null;
  // Een ander account heeft een ander thuispad op dropbox.com.
  thuispad = null;
  const redis = getOptionalRedis();
  if (!redis) return;
  await redis.del(TOKEN_KEY).catch(() => {});
}

function bruikbaar(bewaard: BewaardToken | null): string | null {
  return bewaard && bewaard.verlooptOp > Date.now() ? bewaard.token : null;
}

/** Wisselt het gedeelde refresh-token in voor een kortlevend access-token. */
export async function getSharedAccessToken(): Promise<string> {
  const uitGeheugen = bruikbaar(tokenInGeheugen);
  if (uitGeheugen) return uitGeheugen;
  if (tokenOnderweg) return tokenOnderweg;

  tokenOnderweg = (async () => {
    const redis = getOptionalRedis();
    if (redis) {
      // Een andere instantie kan 'm net opgehaald hebben. Een kapotte of
      // onverwachte waarde mag hier nooit doorwerken: dan zou één rare regel
      // in Redis heel Dropbox platleggen tot hij vanzelf verloopt.
      const uitRedis = await redis
        .get(TOKEN_KEY)
        .then((ruw) => (ruw ? (JSON.parse(ruw) as BewaardToken) : null))
        .catch(() => null);
      const bruikbaarUitRedis = bruikbaar(uitRedis);
      if (bruikbaarUitRedis && uitRedis) {
        tokenInGeheugen = uitRedis;
        return bruikbaarUitRedis;
      }
    }

    const { clientId, clientSecret, refreshToken } = await requireDropboxConfig();
    const { accessToken, geldigSeconden } = await refreshAccessToken(
      clientId,
      clientSecret,
      refreshToken
    );
    const verlooptOp = Date.now() + Math.max(0, geldigSeconden * 1000 - TOKEN_MARGE_MS);
    tokenInGeheugen = { token: accessToken, verlooptOp };
    if (redis) {
      // Dezelfde marge als hierboven, zodat Redis 'm niet langer aanbiedt dan
      // wij 'm zelf zouden gebruiken.
      const ttl = Math.max(1, Math.floor((verlooptOp - Date.now()) / 1000));
      await redis.set(TOKEN_KEY, JSON.stringify(tokenInGeheugen), "EX", ttl).catch(() => {});
    }
    return accessToken;
  })();

  try {
    return await tokenOnderweg;
  } catch (err) {
    // Een mislukte refresh mag de volgende aanvraag niet blokkeren.
    tokenInGeheugen = null;
    throw err;
  } finally {
    tokenOnderweg = null;
  }
}

export function sanitizePathSegment(value: string): string {
  // Dropbox staat geen /, backslash of andere padtekens toe in mapnamen.
  return value.replace(/[/\\:*?"<>|]/g, "-").trim().replace(/\s+/g, " ");
}

export type ProjectKind = "energielabel" | "nen" | "media";

// Eén platte hoofdmap per soort opname ("Automatie Energielabels" /
// "Automatie NEN2580" — geen geneste Automatie/Energielabels-mappen) met
// daarin direct de projectmap per adres. Sorteert door de naam met een "A"
// vanzelf hoog in de mappenlijst, en is in twee klikken te vinden i.p.v.
// door meerdere niveaus (Plaats, dan Straat) te moeten klikken.
export function projectFolderPath(
  kind: ProjectKind,
  woonplaats: string,
  straatEnNummer: string
): string {
  const root =
    kind === "nen"
      ? "Automatie NEN2580"
      : kind === "media"
        ? "Automatie Media"
        : "Automatie Energielabels";
  return `/${root}/${sanitizePathSegment(straatEnNummer)}, ${sanitizePathSegment(woonplaats)}`;
}

// Vaste onderverdeling per opname — zelfde structuur als het sjabloon dat
// WeGoGroen al gebruikte ("LEEG kopie"), nu automatisch per adres aangemaakt.
/**
 * De archiefmap binnen een hoofdmap: daar gaat afgerond werk heen, zodat
 * "Automatie Energielabels" laat zien waar nog aan gewerkt wordt in plaats van
 * een lijst van alles wat er ooit was.
 *
 * Voor de rest van de app mag dat geen verschil maken. Een projectmap die in
 * het archief staat, moet nog steeds gevonden worden — anders maakt de uploader
 * bij het volgende werk een tweede, lege map naast de bestaande en staan de
 * foto's in de ene en het label in de andere.
 */
export { isMaandMap, maandMapNaam } from "@/lib/archief-maand";
export const ARCHIEF_MAP = "Afgerond";
const ARCHIEF_LOWER = ARCHIEF_MAP.toLowerCase();


/**
 * Splitst het pad ná de hoofdmap in "welke projectmap" en "wat daarbinnen".
 * Een gearchiveerd project staat één niveau dieper; deze functie maakt dat
 * verschil onzichtbaar voor de tellers hieronder.
 */
function projectDelen(delen: string[]): { sleutel: string; binnen: string[] } | null {
  let zonderArchief = delen[0] === ARCHIEF_LOWER ? delen.slice(1) : delen;
  // Sinds de indeling per maand kan er nog een niveau tussen zitten.
  if (delen[0] === ARCHIEF_LOWER && zonderArchief[0] && isMaandMap(zonderArchief[0])) {
    zonderArchief = zonderArchief.slice(1);
  }
  if (!zonderArchief[0]) return null;
  return { sleutel: zonderArchief[0], binnen: zonderArchief.slice(1) };
}

export const PROJECT_SUBFOLDERS = [
  "BAG",
  "DOT3D",
  "Energielabel",
  "Foto's",
  "Isolatie bewijs",
  "LAZ",
  "Onderbouwing",
  "Opdrachtbevestiging",
  "Opname formulier",
  "Plattegronden",
  "VABI",
];

// Structuur van het NEN2580-sjabloon ("Voorbeeld Map NEN2580" in Dropbox).
export const NEN_PROJECT_SUBFOLDERS = ["Additionals", "Optimized", "Photo's", "RAW", "Video"];

/**
 * Media-opnames: los van een energielabel of NEN2580 wordt er ook beeld
 * aangeleverd voor de verkoopstyling van een pand.
 *
 * Twee kanten: "In" is wat de opnemer aanlevert, "OUT" is wat de bewerker
 * oplevert. Het onbewerkte materiaal staat een niveau dieper in "In/Raw" —
 * dan is er in "In" plaats voor wat er verder nog binnenkomt (aanlevering van
 * de makelaar, een tweede bezoek) zonder dat dat tussen de camerabestanden
 * belandt. Beide kanten dezelfde drie mappen per soort, zodat "Photo's" aan
 * de OUT-kant hetzelfde betekent als aan de In-kant.
 */
export const MEDIA_PROJECT_SUBFOLDERS = [
  "In",
  "In/Raw",
  "In/Raw/Photo's",
  "In/Raw/Video",
  "In/Raw/360",
  "OUT",
  "OUT/Photo's",
  "OUT/Video",
  "OUT/360",
];

/**
 * Maakt meerdere mappen in één API-call aan via Dropbox's batch-endpoint.
 * create_folder_v2 in een Promise.all voor 11 mappen tegelijk loopt binnen
 * de kortingsregels van Dropbox vast op "too_many_write_operations" (429) —
 * de batch-API is precies hiervoor bedoeld en telt als één schrijfactie.
 */
export async function createFolders(accessToken: string, paths: string[]): Promise<void> {
  const res = await fetch(`${DROPBOX_API_BASE}/files/create_folder_batch`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ paths, autorename: false, force_async: false }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new DropboxApiError(res.status, `Dropbox create_folder_batch failed: ${res.status} ${body}`);
  }

  let data = (await res.json()) as { ".tag": string; async_job_id?: string };

  // Bij veel mappen ineens (niet ons geval met 11, maar toekomstvast) kan
  // Dropbox de aanvraag asynchroon afhandelen — dan even pollen tot 'm klaar is.
  if (data[".tag"] === "async_job_id" && data.async_job_id) {
    const jobId = data.async_job_id;
    for (let attempt = 0; attempt < 10; attempt++) {
      await new Promise((r) => setTimeout(r, 500));
      const checkRes = await fetch(`${DROPBOX_API_BASE}/files/create_folder_batch/check`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ async_job_id: jobId }),
      });
      if (!checkRes.ok) {
        const body = await checkRes.text().catch(() => "");
        throw new DropboxApiError(checkRes.status, `Dropbox batch check failed: ${checkRes.status} ${body}`);
      }
      data = (await checkRes.json()) as { ".tag": string };
      if (data[".tag"] !== "in_progress") break;
    }
  }
  // "complete" met per-map path/conflict-fouten is prima — die mappen
  // bestonden al van een eerdere opname op hetzelfde adres.
}

/**
 * Submappen onder een basismap, per diepteniveau aangemaakt: een geneste map
 * ("In/Raw/Photo's") kan pas als zijn ouder bestaat, en binnen één batch ligt
 * de volgorde niet vast. Mappen die er al staan zijn geen fout.
 */
export async function maakSubmappen(
  accessToken: string,
  basis: string,
  submappen: string[]
): Promise<void> {
  const perDiepte = new Map<number, string[]>();
  for (const naam of submappen) {
    const diepte = naam.split("/").length;
    perDiepte.set(diepte, [...(perDiepte.get(diepte) ?? []), naam]);
  }
  for (const diepte of [...perDiepte.keys()].sort((a, b) => a - b)) {
    await createFolders(
      accessToken,
      perDiepte.get(diepte)!.map((naam) => `${basis}/${naam}`)
    );
  }
}

export async function createFolder(accessToken: string, path: string): Promise<void> {
  const res = await fetch(`${DROPBOX_API_BASE}/files/create_folder_v2`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ path, autorename: false }),
  });
  if (res.ok) return;

  const body = await res.text().catch(() => "");
  // Map bestaat al: prima, dat is precies de bedoeling bij een tweede opname
  // op hetzelfde adres.
  if (res.status === 409 && body.includes("path/conflict")) return;
  throw new DropboxApiError(res.status, `Dropbox create_folder_v2 failed: ${res.status} ${body}`);
}

/** Hoe een upload omgaat met een bestand dat er al staat. */
export interface Schrijfwijze {
  mode: "add" | "overwrite";
  autorename: boolean;
}
const OVERSCHRIJVEN: Schrijfwijze = { mode: "overwrite", autorename: false };

/** Uploadt een bestand naar Dropbox; overschrijft stilzwijgend als het al bestaat. */
export async function uploadFile(
  accessToken: string,
  path: string,
  content: Buffer,
  /** Standaard overschrijven; zie schrijfwijze() in lib/media-folders.ts. */
  schrijf: Schrijfwijze = OVERSCHRIJVEN
): Promise<void> {
  const res = await fetch(`${DROPBOX_CONTENT_BASE}/files/upload`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/octet-stream",
      "Dropbox-API-Arg": safeHeaderJson({ path, ...schrijf, mute: true }),
    },
    body: new Uint8Array(content),
  });
  if (res.ok) return;
  const body = await res.text().catch(() => "");
  throw new DropboxApiError(res.status, `Dropbox files/upload failed: ${res.status} ${body}`);
}

/**
 * Vraagt een kortlopende uploadlink aan waarmee de browser het bestand
 * rechtstreeks bij Dropbox kan afleveren (geen omweg via onze server, geen
 * ~4,5MB-limiet per aanroep). Geldig voor precies dit ene pad; het
 * account-token blijft server-side. Dropbox staat via deze weg bestanden tot
 * 150MB toe — daarboven blijft de chunked route hieronder nodig.
 */
export async function createTemporaryUploadLink(
  accessToken: string,
  path: string,
  schrijf: Schrijfwijze = OVERSCHRIJVEN
): Promise<string> {
  const res = await fetch(`${DROPBOX_API_BASE}/files/get_temporary_upload_link`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      commit_info: { path, ...schrijf, mute: true },
      duration: 3600,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new DropboxApiError(res.status, `Dropbox get_temporary_upload_link failed: ${res.status} ${body}`);
  }
  const data = (await res.json()) as { link: string };
  return data.link;
}

// Vercel accepteert per serverless-aanroep maximaal ~4,5MB in de request-
// body (harde platformlimiet, niet instelbaar) — een normale iPad-foto of
// RAW-scan zit daar al snel overheen. Grotere bestanden gaan daarom in
// stukken via Dropbox's eigen upload-session-API, zodat elk los verzoek
// vanaf de browser klein genoeg blijft.
/**
 * Start een "concurrent" upload-sessie: daarbij mogen de blokken in
 * willekeurige volgorde en tegelijk verstuurd worden, i.p.v. keurig na
 * elkaar. Dat maakt grote bestanden fors sneller, terwijl het account-token
 * gewoon server-side blijft. Voorwaarde van Dropbox: bij het starten gaat er
 * nog geen data mee, en elk blok behalve het laatste moet een veelvoud van
 * 4MB zijn.
 */
export async function startConcurrentUploadSession(accessToken: string): Promise<string> {
  const res = await fetch(`${DROPBOX_CONTENT_BASE}/files/upload_session/start`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/octet-stream",
      "Dropbox-API-Arg": safeHeaderJson({ close: false, session_type: { ".tag": "concurrent" } }),
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new DropboxApiError(res.status, `Dropbox upload_session/start (concurrent) failed: ${res.status} ${body}`);
  }
  const data = (await res.json()) as { session_id: string };
  return data.session_id;
}

export async function startUploadSession(accessToken: string, chunk: Buffer): Promise<string> {
  const res = await fetch(`${DROPBOX_CONTENT_BASE}/files/upload_session/start`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/octet-stream",
      "Dropbox-API-Arg": safeHeaderJson({ close: false }),
    },
    body: new Uint8Array(chunk),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new DropboxApiError(res.status, `Dropbox upload_session/start failed: ${res.status} ${body}`);
  }
  const data = (await res.json()) as { session_id: string };
  return data.session_id;
}

export async function appendUploadSession(
  accessToken: string,
  sessionId: string,
  offset: number,
  chunk: Buffer,
  /** Sluit de sessie af. Bij een concurrent-sessie moet het blok dat het
      bestand compleet maakt dit zetten, anders weigert finish met
      "concurrent_session_not_closed". */
  close = false
): Promise<void> {
  const res = await fetch(`${DROPBOX_CONTENT_BASE}/files/upload_session/append_v2`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/octet-stream",
      "Dropbox-API-Arg": safeHeaderJson({ cursor: { session_id: sessionId, offset }, close }),
    },
    body: new Uint8Array(chunk),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new DropboxApiError(res.status, `Dropbox upload_session/append_v2 failed: ${res.status} ${body}`);
  }
}

export async function finishUploadSession(
  accessToken: string,
  sessionId: string,
  offset: number,
  path: string,
  chunk: Buffer,
  schrijf: Schrijfwijze = OVERSCHRIJVEN
): Promise<void> {
  const res = await fetch(`${DROPBOX_CONTENT_BASE}/files/upload_session/finish`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/octet-stream",
      "Dropbox-API-Arg": safeHeaderJson({
        cursor: { session_id: sessionId, offset },
        commit: { path, ...schrijf, mute: true },
      }),
    },
    body: new Uint8Array(chunk),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new DropboxApiError(res.status, `Dropbox upload_session/finish failed: ${res.status} ${body}`);
  }
}

/**
 * Laat Dropbox zélf een bestand ophalen bij een URL, in plaats van het door
 * onze serverless-functie te pompen. Gebruikt voor de finale bestanden uit
 * SharePoint: die komen met een kortlevende Graph-download-URL, en zo raken
 * de megabytes nooit Vercel — geen geheugenpiek en geen time-out op een
 * grote plattegrond.
 *
 * Let op: save_url kent geen overwrite-modus (Dropbox hernoemt bij een
 * conflict naar "bestand (1).pdf"). De aanroeper moet dus zelf overslaan wat
 * er al staat — zie syncSharePointFiles.
 */
export async function saveUrl(
  accessToken: string,
  path: string,
  url: string
): Promise<{ done: boolean; jobId: string | null }> {
  // Via dropboxPost: bij 429 wachten zoals Dropbox vraagt, in plaats van de
  // hele oplevering te laten vallen. Zie checkSaveUrlJob.
  const res = await dropboxPost(accessToken, "/files/save_url", { path, url });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new DropboxApiError(res.status, `Dropbox files/save_url failed: ${res.status} ${body}`);
  }
  const data = (await res.json()) as { ".tag": string; async_job_id?: string };
  if (data[".tag"] === "async_job_id" && data.async_job_id) {
    return { done: false, jobId: data.async_job_id };
  }
  return { done: true, jobId: null };
}

/** Status van een save_url-opdracht: "in_progress" | "complete" | "failed". */
export async function checkSaveUrlJob(
  accessToken: string,
  jobId: string
): Promise<{ status: string; error: string | null }> {
  /*
    Via dropboxPost, dus met wachten op retry_after bij een 429.

    Pieter Postsingel 49, 19 oktober: een oplevering met vier pointclouds liet
    de status van alle opdrachten tegelijk om de twee seconden opvragen. Dropbox
    antwoordde met too_many_requests (retry_after 10), deze functie gooide, en
    de route gaf een kale 500 — veertien keer in een kwartier, want elke nieuwe
    poging begon het opvragen opnieuw.
  */
  const res = await dropboxPost(accessToken, "/files/save_url/check_job_status", { async_job_id: jobId });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new DropboxApiError(res.status, `Dropbox save_url/check_job_status failed: ${res.status} ${body}`);
  }
  const data = (await res.json()) as { ".tag": string; failed?: unknown };
  return {
    status: data[".tag"],
    error: data[".tag"] === "failed" ? JSON.stringify(data.failed ?? {}) : null,
  };
}

/** Verwijdert een bestand — gebruikt om een per ongeluk in de verkeerde map
    geüploade RAW-scan (herkenbaar aan "_raw.dp" in de bestandsnaam) weer weg
    te halen uit Optimized. */
export async function deleteFile(accessToken: string, path: string): Promise<void> {
  const res = await fetch(`${DROPBOX_API_BASE}/files/delete_v2`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ path }),
  });
  if (res.ok) return;
  const body = await res.text().catch(() => "");
  // Al weg: prima, dat is precies de bedoeling.
  if (res.status === 409 && body.includes("path_lookup/not_found")) return;
  throw new DropboxApiError(res.status, `Dropbox files/delete_v2 failed: ${res.status} ${body}`);
}

/** Wat Dropbox over een deellink teruggeeft, voor zover we ernaar kijken. */
export interface DeellinkMeta {
  url: string;
  link_permissions?: {
    effective_audience?: { ".tag"?: string };
    resolved_visibility?: { ".tag"?: string };
    require_password?: boolean;
  };
}

/**
 * Opent deze link bij iedereen die hem heeft, zonder inlog en zonder wachtwoord?
 *
 * `effective_audience` is wat er werkelijk geldt, ná het teambeleid; een link
 * die als openbaar is aangevraagd kan daar alsnog op "team" uitkomen. Ontbreekt
 * dat veld, dan zegt `resolved_visibility` hetzelfde in de oudere bewoording.
 * Zegt Dropbox er niets over, dan is dat geen ja.
 */
export function isOpenbareLink(meta: DeellinkMeta): boolean {
  const rechten = meta.link_permissions;
  if (!rechten || rechten.require_password === true) return false;
  const publiek = rechten.effective_audience?.[".tag"] ?? rechten.resolved_visibility?.[".tag"];
  return publiek === "public";
}

/** Iedereen met de link mag kijken. Expliciet, zodat de standaard van het team er niet toe doet. */
const OPENBAAR = { audience: "public", access: "viewer" } as const;

/**
 * De deellink van een bestand of map: de bestaande als die er is, anders een
 * nieuwe. Wat terugkomt is altijd openbaar.
 *
 * Tot 26 november vroeg dit niets over de zichtbaarheid en kreeg de link wat
 * het team als standaard had staan. Dat was toevallig "iedereen", maar één
 * wijziging in de beheerconsole had elke nieuwe link — ook die naar een klant
 * gaat — stil tot "alleen team" gemaakt. Nu vragen we er uitdrukkelijk om, en
 * een bestaande link die níet openbaar is wordt het alsnog gemaakt. Lukt dat
 * niet (het teambeleid verbiedt het), dan is dat een fout en geen link: een
 * adres waar de klant op een inlogscherm uitkomt is erger dan geen adres.
 */
export async function getOrCreateSharedLink(accessToken: string, path: string): Promise<string> {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
  };

  let meta: DeellinkMeta;
  const create = await fetch(`${DROPBOX_API_BASE}/sharing/create_shared_link_with_settings`, {
    method: "POST",
    headers,
    body: JSON.stringify({ path, settings: OPENBAAR }),
  });
  if (create.ok) {
    meta = (await create.json()) as DeellinkMeta;
  } else {
    const body = await create.text().catch(() => "");
    if (!body.includes("shared_link_already_exists")) {
      throw new DropboxApiError(
        create.status,
        `Dropbox create_shared_link_with_settings failed: ${create.status} ${body}`
      );
    }

    // Al een link voor deze map: die bestaande ophalen i.p.v. te falen.
    const list = await fetch(`${DROPBOX_API_BASE}/sharing/list_shared_links`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path, direct_only: true }),
    });
    if (!list.ok) {
      const listBody = await list.text().catch(() => "");
      throw new DropboxApiError(
        list.status,
        `Dropbox list_shared_links failed: ${list.status} ${listBody}`
      );
    }
    const listData = (await list.json()) as { links: DeellinkMeta[] };
    if (!listData.links[0]) {
      throw new DropboxApiError(500, "Dropbox meldde een bestaande link, maar gaf er geen terug");
    }
    // Staat er een openbare tussen, dan die; anders de eerste, die hieronder openbaar wordt gemaakt.
    meta = listData.links.find(isOpenbareLink) ?? listData.links[0];
  }

  if (isOpenbareLink(meta)) return meta.url;

  // Dezelfde link, hetzelfde adres — alleen de instelling verandert.
  const wijzig = await fetch(`${DROPBOX_API_BASE}/sharing/modify_shared_link_settings`, {
    method: "POST",
    headers,
    body: JSON.stringify({ url: meta.url, settings: { audience: "public", require_password: false } }),
  });
  if (!wijzig.ok) {
    const body = await wijzig.text().catch(() => "");
    throw new DropboxApiError(
      wijzig.status,
      `De deellink is niet openbaar en Dropbox wil hem niet openbaar maken: ${wijzig.status} ${body}`
    );
  }
  const gewijzigd = (await wijzig.json()) as DeellinkMeta;
  if (!isOpenbareLink(gewijzigd)) {
    throw new DropboxApiError(
      409,
      "De deellink is niet openbaar te maken — het delen buiten het team staat bij Dropbox waarschijnlijk uit"
    );
  }
  return gewijzigd.url;
}

/**
 * Zorgt dat er een Dropbox-map + deelbare link is voor dit adres. Geeft de
 * link terug, of null als Dropbox niet geconfigureerd is — dat mag de rest
 * van het aanmaken van de taak niet blokkeren.
 */
export async function ensureProjectFolder(
  kind: ProjectKind,
  woonplaats: string,
  straatEnNummer: string
): Promise<{ path: string; url: string; subfolders: string[] } | null> {
  let accessToken: string;
  try {
    accessToken = await getSharedAccessToken();
  } catch {
    return null;
  }
  // Eerst kijken of er al een map voor dit adres staat — óók onder een iets
  // andere schrijfwijze ("58 3" i.p.v. "58-3", een afgekorte straatnaam) of
  // met een statusbolletje ervoor. Zonder deze stap bouwde deze functie blind
  // het canonieke pad en kwam er een tweede map naast te staan: de foto's in
  // de ene, het label in de andere, en niemand die dat merkt.
  const bestaand = await findProjectFolder(accessToken, kind, woonplaats, straatEnNummer).catch(
    () => null
  );
  const path = bestaand?.path ?? projectFolderPath(kind, woonplaats, straatEnNummer);
  const subfolders =
    kind === "nen"
      ? NEN_PROJECT_SUBFOLDERS
      : kind === "media"
        ? MEDIA_PROJECT_SUBFOLDERS
        : PROJECT_SUBFOLDERS;
  await createFolder(accessToken, path);
  await maakSubmappen(accessToken, path, subfolders);
  // Bijlage G hoort bij elke energielabel-opname: de adviseur vult erin welke
  // informatie er beschikbaar was. Alleen bij energielabels — NEN2580 en media
  // kennen deze bijlage niet.
  if (kind === "energielabel") {
    await voegBijlageGToe(accessToken, path);
  }

  // Straatbeeld en luchtfoto helpen bij een energielabel of NEN2580: daar is
  // het naslag bij de opname. Bij media niet — die map is de aanlevering van
  // de opnemer, en beeld van Google dat daartussen staat gaat mee de
  // bewerking in als was het zelf geschoten. Het scheelt ook de tijd die de
  // opnemer stond te wachten: ophalen én uploaden gebeurt vóórdat de map
  // klaar gemeld wordt.
  //
  // NEN2580 gebruikt "Photo's" i.p.v. "Foto's"; zonder dit onderscheid zou er
  // een losse extra map in het NEN-sjabloon verschijnen.
  if (kind !== "media") {
    await addStreetViewPhotos(
      accessToken,
      `${path}/${kind === "nen" ? "Photo's" : "Foto's"}`,
      woonplaats,
      straatEnNummer
    );
  }
  const url = await getOrCreateSharedLink(accessToken, path);
  // De aangemaakte submappen teruggeven, zodat de app kan tonen wat er
  // klaarstaat i.p.v. dat de opnemer in Dropbox moet gaan kijken.
  return { path, url, subfolders };
}

/**
 * Zet het automatische beeldmateriaal (straatbeeld voorkant/linkerhoek/
 * rechterhoek plus de luchtfoto) in "Foto's" van een net aangemaakte
 * projectmap. Faalt nooit hard: geen foto's is vervelend, geen projectmap is
 * blokkerend.
 *
 * Alleen bij een lege map — zodra er foto's van de opname in staan zijn deze
 * niet meer nodig, en een tweede opname op hetzelfde adres mag nooit een
 * handmatig vervangen gevelfoto overschrijven.
 */
/**
 * Zet Bijlage G (ISSO 82.1) los in de projectmap, tussen de submappen.
 *
 * Bewust niet in een submap: de adviseur moet hem invullen, en dan hoort hij
 * in het zicht te liggen zodra je de map van het adres opent — niet twee
 * klikken diep.
 *
 * Nooit overschrijven: staat er al iets met "Bijlage G" in de naam, dan is dat
 * de ingevulde versie van de adviseur en die is onvervangbaar. Faalt nooit
 * hard — een ontbrekende bijlage is vervelend, een projectmap die niet
 * aangemaakt wordt is blokkerend.
 */
export async function voegBijlageGToe(
  accessToken: string,
  projectPad: string
): Promise<{ geplaatst: boolean; reden: string }> {
  try {
    // listFolderFiles kijkt alleen naar losse bestanden, niet in de submappen —
    // precies het niveau waar de bijlage hoort te liggen.
    const bestaand = await listFolderFiles(accessToken, projectPad).catch(() => []);
    if (bestaand.some((b) => b.name.toLowerCase().includes("bijlage g"))) {
      return { geplaatst: false, reden: "stond er al" };
    }
    await uploadFile(accessToken, `${projectPad}/${BIJLAGE_G_BESTANDSNAAM}`, bijlageGInhoud());
    console.log("[BIJLAGE-G] geplaatst", { pad: `${projectPad}/${BIJLAGE_G_BESTANDSNAAM}` });
    return { geplaatst: true, reden: "geplaatst" };
  } catch (err) {
    const reden = err instanceof Error ? err.message : String(err);
    console.error("[BIJLAGE-G] plaatsen mislukt", { pad: projectPad, error: reden });
    return { geplaatst: false, reden };
  }
}

async function addStreetViewPhotos(
  accessToken: string,
  fotoPath: string,
  woonplaats: string,
  straatEnNummer: string
): Promise<void> {
  try {
    const existing = await listFolderFiles(accessToken, fotoPath);
    if (existing.length > 0) return;

    const photos = await fetchProjectPhotos(woonplaats, straatEnNummer);
    if (photos.length === 0) return;

    for (const photo of photos) {
      await uploadFile(accessToken, `${fotoPath}/${photo.filename}`, photo.content);
    }
    console.log("[STREETVIEW] beeldmateriaal geplaatst", {
      pad: fotoPath,
      bestanden: photos.map((p) => p.filename),
    });
  } catch (err) {
    // Street View is een extraatje — nooit reden om het aanmaken van de
    // projectmap te laten mislukken. Wel loggen, anders faalt het onzichtbaar.
    console.error("[STREETVIEW] beeldmateriaal plaatsen mislukt", {
      pad: fotoPath,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export interface DropboxFileEntry {
  name: string;
  size: number;
}

/**
 * Lijst bestanden (geen submappen) in een projectmap — gebruikt om op de
 * documentenpagina automatisch te tonen wat er al via Dropbox is
 * geüpload, zonder dat de opnemer dat handmatig hoeft te melden.
 */
export async function listFolderFiles(
  accessToken: string,
  path: string
): Promise<DropboxFileEntry[]> {
  const res = await fetch(`${DROPBOX_API_BASE}/files/list_folder`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ path, recursive: false }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    // Map bestaat (nog) niet — gewoon een lege lijst, geen harde fout: dat
    // kan gebeuren bij een nieuw adres waar de map net is aangemaakt.
    if (res.status === 409 && body.includes("path/not_found")) return [];
    throw new DropboxApiError(res.status, `Dropbox list_folder failed: ${res.status} ${body}`);
  }

  const data = (await res.json()) as {
    entries: { ".tag": string; name: string; size?: number }[];
  };

  return data.entries
    .filter((e) => e[".tag"] === "file")
    .map((e) => ({ name: e.name, size: e.size ?? 0 }));
}

/**
 * Bestaat deze map in Dropbox?
 *
 * Niet listFolderFiles gebruiken voor die vraag: die geeft bij een onbekend pad
 * bewust een lege lijst terug, en dan is "leeg" niet te onderscheiden van "er
 * niet". Voor een route die nooit een projectmap mag laten ontstaan is dat
 * precies het verschil dat ertoe doet — een upload naar een pad dat er niet is,
 * maakt de hele map alsnog aan.
 */
export async function folderExists(accessToken: string, path: string): Promise<boolean> {
  const res = await fetch(`${DROPBOX_API_BASE}/files/get_metadata`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ path }),
  });
  if (res.ok) {
    const data = (await res.json()) as { ".tag"?: string };
    return data[".tag"] === "folder";
  }
  const body = await res.text().catch(() => "");
  if (res.status === 409 && body.includes("not_found")) return false;
  throw new DropboxApiError(res.status, `Dropbox get_metadata failed: ${res.status} ${body}`);
}

/**
 * De metagegevens van één bestand of map, op pad of op id ("id:...").
 *
 * Geeft null als het er niet is, en gooit alleen bij een echte storing — zodat
 * de aanroeper "bestaat niet" niet hoeft af te leiden uit een foutmelding.
 */
export async function getMetadata(
  accessToken: string,
  padOfId: string
): Promise<{ ".tag"?: string; id?: string; name?: string; path_display?: string; path_lower?: string } | null> {
  const res = await fetch(`${DROPBOX_API_BASE}/files/get_metadata`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ path: padOfId }),
  });
  if (res.ok) {
    return (await res.json()) as { ".tag"?: string; id?: string; name?: string; path_display?: string; path_lower?: string };
  }
  const body = await res.text().catch(() => "");
  if (res.status === 409 && body.includes("not_found")) return null;
  throw new DropboxApiError(res.status, `Dropbox get_metadata failed: ${res.status} ${body}`);
}

/** Directe download-link (i.p.v. de Dropbox-voorbeeldpagina) voor externe
    diensten zoals Mediatask die zelf het bestand ophalen via een URL. */
function toDirectDownloadUrl(shareUrl: string): string {
  if (/[?&]dl=0\b/.test(shareUrl)) return shareUrl.replace(/dl=0\b/, "dl=1");
  return shareUrl.includes("?") ? `${shareUrl}&dl=1` : `${shareUrl}?dl=1`;
}

/**
 * Een tijdelijke link naar één bestand: vier uur geldig, geen blijvend spoor.
 *
 * Bewust niet getOrCreateSharedLink: die maakt een permanente deellink, en
 * dertig bestanden bekijken zou dan dertig bestanden voorgoed deelbaar maken.
 * Voor het beoordelen van een oplevering wil je precies het omgekeerde — kijken
 * zonder iets te veranderen.
 */
export async function getTemporaryLink(accessToken: string, path: string): Promise<string> {
  const res = await fetch(`${DROPBOX_API_BASE}/files/get_temporary_link`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
  if (!res.ok) {
    throw new Error(`Dropbox tijdelijke link mislukt (${res.status})`);
  }
  const data = (await res.json()) as { link: string };
  return data.link;
}

/**
 * Alle bestanden in een map, met een tijdelijke link per stuk.
 *
 * De links worden in groepjes opgehaald: bij dertig bestanden is één-voor-één
 * wachten zo'n dertig ritjes naar Dropbox achter elkaar, en dan staat het
 * scherm te wachten op een lijstje.
 */
export async function listFolderWithTemporaryLinks(
  accessToken: string,
  folderPath: string,
  /** Alleen deze bestandsnamen (hoofdletterongevoelig); leeg = alles. */
  alleen: string[] = []
): Promise<{ name: string; size: number; url: string | null }[]> {
  const gevraagd = new Set(alleen.map((n) => n.toLowerCase()));
  const files = (await listFolderFiles(accessToken, folderPath)).filter(
    (f) => gevraagd.size === 0 || gevraagd.has(f.name.toLowerCase())
  );
  const uit: { name: string; size: number; url: string | null }[] = [];
  const GROEP = 6;
  for (let i = 0; i < files.length; i += GROEP) {
    const groep = files.slice(i, i + GROEP);
    const links = await Promise.all(
      groep.map((f) =>
        getTemporaryLink(accessToken, `${folderPath}/${f.name}`).catch(() => null)
      )
    );
    groep.forEach((f, n) => uit.push({ name: f.name, size: f.size, url: links[n] }));
  }
  return uit;
}

/**
 * Eén gedeelde link naar een hele map, plus hoeveel bestanden erin zitten.
 *
 * Dit verving een link per bestand in de Mediatask-opmerking. Dat was niet
 * alleen onleesbaar bij dertig foto's, het was ook traag: per bestand een
 * aparte create_shared_link, achter elkaar. Nu is het één aanroep voor de map.
 *
 * Bewust géén directe download-URL: bij een map betekent dl=1 dat er meteen een
 * zip begint te lopen, terwijl de verwerker eerst wil zien wat erin zit.
 *
 * Geeft null bij een lege of onbestaande map — daar hoort geen kopje met een
 * link bij.
 */
export async function getFolderLinkWithCount(
  accessToken: string,
  folderPath: string
): Promise<{ url: string; count: number } | null> {
  const files = await listFolderFiles(accessToken, folderPath);
  if (files.length === 0) return null;
  return { url: await getOrCreateSharedLink(accessToken, folderPath), count: files.length };
}

export async function getFileDirectLinks(accessToken: string, folderPath: string): Promise<string[]> {
  const files = await listFolderFiles(accessToken, folderPath);
  const links: string[] = [];
  for (const file of files) {
    const url = await getOrCreateSharedLink(accessToken, `${folderPath}/${file.name}`);
    links.push(toDirectDownloadUrl(url));
  }
  return links;
}

/** Downloadt de ruwe inhoud van een bestand — gebruikt om Dropbox-bestanden
    door te zetten naar ClickUp zonder ze ergens tussentijds op te slaan. */
export async function downloadFile(accessToken: string, path: string): Promise<Blob> {
  const res = await fetch("https://content.dropboxapi.com/2/files/download", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Dropbox-API-Arg": safeHeaderJson({ path }),
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new DropboxApiError(res.status, `Dropbox files/download failed: ${res.status} ${body}`);
  }
  return res.blob();
}

/**
 * Opent een leesstroom op een bestand in Dropbox, zonder het eerst helemaal in
 * het geheugen te trekken.
 *
 * Nodig omdat een scan van honderden MB's anders het geheugen van een
 * serverless-functie opblaast. Met een stroom kan hetzelfde bestand direct
 * doorgesluisd worden naar de opslag van Mediatask.
 */
export async function openFileStream(
  accessToken: string,
  path: string
): Promise<{ stream: ReadableStream<Uint8Array>; size: number }> {
  const res = await fetch("https://content.dropboxapi.com/2/files/download", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Dropbox-API-Arg": safeHeaderJson({ path }),
    },
  });
  if (!res.ok || !res.body) {
    const body = await res.text().catch(() => "");
    throw new DropboxApiError(res.status, `Dropbox files/download failed: ${res.status} ${body}`);
  }
  // Dropbox geeft de metadata mee in een header; de lengte hebben we nodig
  // omdat S3 die meetekent in de handtekening van de uploadlink.
  const meta = res.headers.get("dropbox-api-result");
  const size = meta ? ((JSON.parse(meta) as { size?: number }).size ?? 0) : 0;
  return { stream: res.body, size: size || Number(res.headers.get("content-length") ?? 0) };
}

export async function getCurrentAccount(
  accessToken: string
): Promise<DropboxAccount> {
  const res = await fetch(`${DROPBOX_API_BASE}/users/get_current_account`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new DropboxApiError(
      res.status,
      `Dropbox get_current_account failed: ${res.status} ${body}`
    );
  }

  const data = (await res.json()) as {
    account_id: string;
    email: string;
    name: { display_name: string };
  };

  return {
    accountId: data.account_id,
    email: data.email,
    name: data.name.display_name,
  };
}

/**
 * Waar de API-paden op dropbox.com te vinden zijn.
 *
 * De API ziet de projectmappen als "/Automatie Media/…", maar bij een account
 * in een teamruimte staat diezelfde map op de website (en in de app) onder de
 * eigen map van dat account: "/Info GoGroen/Automatie Media/…". Een link die
 * het API-pad letterlijk overneemt, komt daar op "niet gevonden" uit. Dropbox
 * geeft dat voorvoegsel zelf mee als `home_path`; bij een account zonder
 * teamruimte is er geen voorvoegsel.
 *
 * Eén keer per instantie opgehaald: het verandert alleen als er een ander
 * account gekoppeld wordt, en dan wist storeRefreshToken() het.
 */
let thuispad: string | null = null;

export async function dropboxThuispad(accessToken: string): Promise<string> {
  if (thuispad !== null) return thuispad;
  const res = await fetch(`${DROPBOX_API_BASE}/users/get_current_account`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new DropboxApiError(res.status, `Dropbox get_current_account failed: ${res.status} ${body}`);
  }
  const data = (await res.json()) as { root_info?: { ".tag"?: string; home_path?: string } };
  thuispad = data.root_info?.[".tag"] === "team" ? (data.root_info.home_path ?? "") : "";
  return thuispad;
}

/**
 * Alle bestandspaden onder een map, relatief aan die map ("Onderbouwing/
 * berekening.pdf"). Gebruikt om te zien wat er al staat voordat er een hele
 * SharePoint-map wordt overgehaald — save_url kent geen overschrijven en zou
 * anders "berekening (1).pdf" maken bij een tweede poging.
 */
export interface ProjectFolderSummary {
  /** Mapnaam direct onder de hoofdmap, bv. "Damrak 1, Amsterdam". */
  name: string;
  /** Aantal bestanden ergens in die map, submappen meegerekend. */
  files: number;
}

/**
 * Telt per projectmap hoeveel bestanden er in totaal in staan. Bedoeld om
 * verweesde mappen te vinden: een map met de vaste submapstructuur maar nul
 * bestanden is werk dat nooit begonnen is — meestal doordat het adres ná het
 * aanmaken nog gecorrigeerd werd, waardoor de map onder de oude naam leeg
 * achterbleef.
 *
 * Eén recursieve listing per hoofdmap, want die geeft mappen én bestanden in
 * dezelfde stroom. MAX_PAGINAS is een noodrem: bij een archief dat veel groter
 * wordt dan verwacht liever een onvolledig antwoord dan een cron die vastloopt
 * — de aanroeper krijgt dat te horen via `volledig`.
 */
export async function summarizeProjectFolders(
  accessToken: string,
  root: string
): Promise<{ folders: ProjectFolderSummary[]; volledig: boolean }> {
  // 20 pagina's was genoeg toen de hoofdmap tientallen projecten telde; met
  // het volledige archief erin (450+ projectmappen, elk met vaste indeling)
  // werd de listing halverwege afgekapt — en een afgekapte scan zegt dan
  // "deze map is leeg" over mappen die vol staan. De grens blijft bestaan als
  // noodrem, maar ruim boven wat er werkelijk staat.
  const MAX_PAGINAS = 200;
  const prefix = `${root.toLowerCase()}/`;
  // Sleutel is de map in kleine letters (paden komen zo terug), waarde de
  // weergavenaam plus de bestandsteller.
  const perMap = new Map<string, ProjectFolderSummary>();
  let cursor: string | null = null;
  let volledig = false;

  for (let pagina = 0; pagina < MAX_PAGINAS; pagina++) {
    const res: Response = await fetch(
      `${DROPBOX_API_BASE}/files/list_folder${cursor ? "/continue" : ""}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(cursor ? { cursor } : { path: root, recursive: true }),
      }
    );

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (res.status === 409 && body.includes("path/not_found")) {
        return { folders: [], volledig: true };
      }
      throw new DropboxApiError(res.status, `Dropbox list_folder failed: ${res.status} ${body}`);
    }

    const data = (await res.json()) as {
      entries: { ".tag": string; name: string; path_lower?: string }[];
      cursor: string;
      has_more: boolean;
    };

    for (const entry of data.entries) {
      const p = entry.path_lower;
      if (!p || !p.startsWith(prefix)) continue;
      const project = projectDelen(p.slice(prefix.length).split("/"));
      // De archiefmap zelf is geen project; die valt hier weg.
      if (!project) continue;

      if (entry[".tag"] === "folder") {
        // Alleen de projectmap zelf telt; de submappen daarbinnen (BAG, LAZ, …)
        // horen bij hun projectmap.
        if (project.binnen.length === 0 && !perMap.has(project.sleutel)) {
          perMap.set(project.sleutel, { name: entry.name, files: 0 });
        }
      } else if (entry[".tag"] === "file") {
        const bestaand = perMap.get(project.sleutel);
        if (bestaand) bestaand.files++;
        // Losse bestanden rechtstreeks in de hoofdmap horen bij geen enkele
        // projectmap; die slaan we over.
        else if (project.binnen.length > 0) {
          perMap.set(project.sleutel, { name: project.sleutel, files: 1 });
        }
      }
    }

    if (!data.has_more) {
      volledig = true;
      break;
    }
    cursor = data.cursor;
  }

  return { folders: [...perMap.values()], volledig };
}

export async function listFilePathsRecursive(
  accessToken: string,
  path: string
): Promise<string[]> {
  const out: string[] = [];
  const prefix = path.toLowerCase();
  let cursor: string | null = null;

  for (;;) {
    const res: Response = await fetch(
      `${DROPBOX_API_BASE}/files/list_folder${cursor ? "/continue" : ""}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(cursor ? { cursor } : { path, recursive: true }),
      }
    );

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      // Map bestaat nog niet — dan staat er per definitie nog niets.
      if (res.status === 409 && body.includes("path/not_found")) return out;
      throw new DropboxApiError(res.status, `Dropbox list_folder failed: ${res.status} ${body}`);
    }

    const data = (await res.json()) as {
      entries: { ".tag": string; path_lower?: string }[];
      cursor: string;
      has_more: boolean;
    };

    for (const entry of data.entries) {
      if (entry[".tag"] !== "file" || !entry.path_lower) continue;
      out.push(entry.path_lower.startsWith(`${prefix}/`) ? entry.path_lower.slice(prefix.length + 1) : entry.path_lower);
    }

    if (!data.has_more) return out;
    cursor = data.cursor;
  }
}

// ---------------------------------------------------------------------------
// Statusmarkering op de projectmap
// ---------------------------------------------------------------------------

/**
 * Dropbox kent wél gekleurde mappen in de webinterface, maar biedt daar geen
 * API voor. De eerste oplossing was een gekleurd bolletje vóór de mapnaam.
 * Dat bleek een vergissing: Windows-programma's (opslaan-dialogen, oudere
 * software) struikelen over zo'n emoji in het pad, en elke statuswissel
 * hernoemde de map onder open Verkenner-vensters vandaan — met "map in
 * gebruik"-meldingen en mislukte opslag-acties als gevolg, precies op de
 * geautomatiseerde mappen.
 *
 * De status leeft daarom nu in Redis (één hash, sleutel = kaal pad in kleine
 * letters) en is zichtbaar in het Business Control Center. De mapnaam blijft
 * schoon. De markers hieronder bestaan nog om bestaande bolletjes te
 * herkennen en op te ruimen.
 */
export const FOLDER_STATUS_MARKERS = {
  /** Alles uit SharePoint staat erin. */
  compleet: "🟢",
  /** Overdracht loopt nog. */
  bezig: "🟠",
  /** Er ontbreekt iets, of het ophalen is mislukt. */
  ontbreekt: "🔴",
} as const;

export type FolderStatus = keyof typeof FOLDER_STATUS_MARKERS;

const MARKER_RE = new RegExp(
  `^(?:${Object.values(FOLDER_STATUS_MARKERS).join("|")})\\s*`
);

/** Mapnaam zonder statusbolletje, zodat vergelijken op adres blijft werken. */
export function stripStatusMarker(name: string): string {
  return name.replace(MARKER_RE, "");
}

/** Huidige status van een mapnaam, of null als er nog geen bolletje voor staat. */
export function statusFromName(name: string): FolderStatus | null {
  for (const [status, marker] of Object.entries(FOLDER_STATUS_MARKERS)) {
    if (name.startsWith(marker)) return status as FolderStatus;
  }
  return null;
}

/**
 * Zoekt de projectmap van dit adres op, óók als er al een statusbolletje voor
 * staat. Zonder dit zou een gemarkeerde map bij een volgende ronde niet meer
 * gevonden worden en zou er een tweede map naast komen te staan.
 */
export async function findProjectFolder(
  accessToken: string,
  kind: ProjectKind,
  woonplaats: string,
  straatEnNummer: string
): Promise<{ path: string; name: string } | null> {
  const canonical = projectFolderPath(kind, woonplaats, straatEnNummer);
  const root = canonical.slice(0, canonical.lastIndexOf("/"));
  const naam = canonical.slice(canonical.lastIndexOf("/") + 1);

  // Eerst waar het werk staat, dan het archief. In die volgorde, want een
  // lopende opname hoort zwaarder te wegen dan een afgeronde met dezelfde naam.
  const archief = `${root}/${ARCHIEF_MAP}`;
  const direct =
    (await zoekInEenMap(accessToken, root, naam)) ?? (await zoekInEenMap(accessToken, archief, naam));
  if (direct) return direct;

  // Dan de maandmappen in het archief, de nieuwste eerst.
  for (const maand of await maandMappen(accessToken, archief)) {
    const gevonden = await zoekInEenMap(accessToken, maand, naam);
    if (gevonden) return gevonden;
  }
  return null;
}

/** De maandmappen in een archief, nieuwste eerst; leeg als er (nog) geen archief is. */
export async function maandMappen(accessToken: string, archief: string): Promise<string[]> {
  const uit: string[] = [];
  let cursor: string | null = null;
  for (;;) {
    const res: Response = await fetch(`${DROPBOX_API_BASE}/files/list_folder${cursor ? "/continue" : ""}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(cursor ? { cursor } : { path: archief, recursive: false }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (res.status === 409 && body.includes("path/not_found")) return [];
      throw new DropboxApiError(res.status, `Dropbox list_folder failed: ${res.status} ${body}`);
    }
    const data = (await res.json()) as {
      entries: { ".tag": string; name: string; path_display?: string }[];
      cursor: string;
      has_more: boolean;
    };
    for (const e of data.entries) {
      if (e[".tag"] === "folder" && isMaandMap(e.name)) uit.push(e.path_display ?? `${archief}/${e.name}`);
    }
    if (!data.has_more) break;
    cursor = data.cursor;
  }
  return uit.sort().reverse();
}

/** Eén map afzoeken op een projectmap die bij dit adres hoort. */
async function zoekInEenMap(
  accessToken: string,
  map: string,
  naam: string
): Promise<{ path: string; name: string } | null> {
  const gezocht = naam.toLowerCase();
  const gezochtAdres = parseProjectFolderName(naam);

  let cursor: string | null = null;
  for (;;) {
    const res: Response = await fetch(
      `${DROPBOX_API_BASE}/files/list_folder${cursor ? "/continue" : ""}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(cursor ? { cursor } : { path: map, recursive: false }),
      }
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      // Geen archiefmap is de normale toestand zolang er niets gearchiveerd is.
      if (res.status === 409 && body.includes("path/not_found")) return null;
      throw new DropboxApiError(res.status, `Dropbox list_folder failed: ${res.status} ${body}`);
    }
    const data = (await res.json()) as {
      entries: { ".tag": string; name: string; path_display?: string }[];
      cursor: string;
      has_more: boolean;
    };
    for (const entry of data.entries) {
      if (entry[".tag"] !== "folder") continue;
      const kaleNaam = stripStatusMarker(entry.name);

      // Eerst de snelle, exacte weg. Daarna een tolerante vergelijking op
      // straat/huisnummer/woonplaats, want dezelfde woning wordt niet overal
      // identiek geschreven ("58-3" vs "58 3", een afgekorte straatnaam). Zonder
      // die tweede kans ontstaat er een tweede map voor hetzelfde huis, met de
      // foto's in de ene en het label in de andere.
      if (kaleNaam.toLowerCase() === gezocht) {
        return { path: entry.path_display ?? `${map}/${entry.name}`, name: entry.name };
      }
      if (gezochtAdres && mapnaamPastBijAdres(kaleNaam, gezochtAdres)) {
        return { path: entry.path_display ?? `${map}/${entry.name}`, name: entry.name };
      }
    }
    if (!data.has_more) return null;
    cursor = data.cursor;
  }
}

const STATUS_HASH = "sharepoint:mapstatus";

/**
 * Redis-veld voor een projectmap: hoofdmap + kale mapnaam, kleine letters.
 *
 * Bewust de hóófdmap en niet de map waar hij toevallig ligt. Een projectmap
 * verhuist namelijk naar "Afgerond" zodra het werk klaar is, en met het
 * volledige pad als sleutel raakte de status bij die verhuizing los van zijn
 * map — het dashboard toonde daarna een streepje bij honderden overdrachten
 * die wél gelukt waren. Het adres verandert niet, de plek wel.
 */
export function statusVeld(root: string, naam: string): string {
  const hoofdmap = root.replace(new RegExp(`/${ARCHIEF_MAP}(/\\d{4}-\\d{2}[^/]*)?$`, "i"), "");
  return `${hoofdmap}/${stripStatusMarker(naam)}`.toLowerCase();
}

/**
 * Legt de overdrachtsstatus van een projectmap vast — in Redis, niet meer in
 * de mapnaam. Geeft het (schone) pad terug.
 *
 * Zelfherstellend: draagt de map nog een bolletje uit de oude aanpak, dan
 * wordt hij hier eenmalig naar de kale naam hernoemd. Dat is veilig voor de
 * deel-link in de ClickUp-taak: Dropbox hangt zo'n link aan de map zelf,
 * niet aan het pad.
 */
export async function setProjectFolderStatus(
  accessToken: string,
  kind: ProjectKind,
  woonplaats: string,
  straatEnNummer: string,
  status: FolderStatus
): Promise<string | null> {
  const huidig = await findProjectFolder(accessToken, kind, woonplaats, straatEnNummer);
  if (!huidig) return null;

  const root = huidig.path.slice(0, huidig.path.lastIndexOf("/"));

  const redis = getOptionalRedis();
  if (redis) {
    await redis.hset(STATUS_HASH, statusVeld(root, huidig.name), status).catch(() => {});
  }

  const kaal = stripStatusMarker(huidig.name);
  if (huidig.name === kaal) return huidig.path;
  return schoonMapNaamOp(accessToken, huidig.path, `${root}/${kaal}`);
}

/** Haalt een oud statusbolletje uit de mapnaam. Conflict (schone naam bestaat
    al, bv. het bekende duplicaat) is niet fataal: dan blijft het oude pad. */
async function schoonMapNaamOp(
  accessToken: string,
  vanPad: string,
  naarPad: string
): Promise<string> {
  const res = await fetch(`${DROPBOX_API_BASE}/files/move_v2`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from_path: vanPad, to_path: naarPad, autorename: false }),
  });
  if (res.ok) return naarPad;
  const body = await res.text().catch(() => "");
  if (res.status === 409 && body.includes("to/conflict")) return vanPad;
  throw new DropboxApiError(res.status, `Dropbox files/move_v2 failed: ${res.status} ${body}`);
}

/** Alle vastgelegde statussen, veld = kaal pad in kleine letters. */
export async function getFolderStatuses(): Promise<Record<string, string>> {
  const redis = getOptionalRedis();
  if (!redis) return {};
  return (await redis.hgetall(STATUS_HASH).catch(() => ({}))) as Record<string, string>;
}

/**
 * Eenmalige opruimronde: haalt de bolletjes uit alle projectmapnamen van een
 * hoofdmap, en bewaart de status die erin zat eerst in Redis zodat er niets
 * verloren gaat. Geeft terug wat er hernoemd is en wat niet kon.
 */
export async function verwijderStatusMarkers(
  accessToken: string,
  root: string
): Promise<{ hernoemd: string[]; overgeslagen: string[] }> {
  const redis = getOptionalRedis();
  const hernoemd: string[] = [];
  const overgeslagen: string[] = [];

  let cursor: string | null = null;
  for (;;) {
    const res: Response = await fetch(
      `${DROPBOX_API_BASE}/files/list_folder${cursor ? "/continue" : ""}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(cursor ? { cursor } : { path: root, recursive: false }),
      }
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (res.status === 409 && body.includes("path/not_found")) break;
      throw new DropboxApiError(res.status, `Dropbox list_folder failed: ${res.status} ${body}`);
    }
    const data = (await res.json()) as {
      entries: { ".tag": string; name: string; path_display?: string }[];
      cursor: string;
      has_more: boolean;
    };

    for (const entry of data.entries) {
      if (entry[".tag"] !== "folder") continue;
      const status = statusFromName(entry.name);
      if (!status) continue;

      if (redis) {
        await redis.hset(STATUS_HASH, statusVeld(root, entry.name), status).catch(() => {});
      }
      const vanPad = entry.path_display ?? `${root}/${entry.name}`;
      const naarPad = `${root}/${stripStatusMarker(entry.name)}`;
      const uitkomst = await schoonMapNaamOp(accessToken, vanPad, naarPad).catch(() => vanPad);
      if (uitkomst === naarPad) hernoemd.push(entry.name);
      else overgeslagen.push(entry.name);
    }

    if (!data.has_more) break;
    cursor = data.cursor;
  }

  return { hernoemd, overgeslagen };
}


export interface ProjectMapDetail {
  /** Ligt Bijlage G los in de projectmap? Het control center leidt hier het
      signaal "bijlage ontbreekt" uit af; een telling van losse bestanden zegt
      niet wélk bestand het is. */
  bijlageG: boolean;
  /** Mapnaam, bv. "Damrak 1, Amsterdam". */
  name: string;
  /** Volledig pad. Nodig sinds afgerond werk in het archief kan staan: de naam
      alleen zegt dan niet meer waar de map ligt, en een deel-link maken op
      hoofdmap + naam wijst naar een plek die niet bestaat. */
  pad: string;
  /** Aantal bestanden in de hele projectmap. */
  files: number;
  /** Per directe submap het aantal bestanden erin (submappen meegerekend).
      Bestanden los in de projectmap staan onder "". */
  perSubmap: Record<string, number>;
}

/**
 * Zelfde recursieve listing als summarizeProjectFolders, maar dan met de
 * verdeling over de submappen erbij.
 *
 * Dat verschil is het hele punt voor het control center: "31 bestanden" zegt
 * niet of de plattegronden erbij zitten. Met de verdeling per submap kun je
 * zeggen dat vier van de vijf verwachte mappen gevuld zijn — een uitspraak die
 * ergens op slaat.
 *
 * Kost niets extra: de listing haalt de paden toch al op, ze werden alleen
 * weggegooid.
 */
export async function detailProjectFolders(
  accessToken: string,
  root: string
): Promise<{ folders: ProjectMapDetail[]; volledig: boolean }> {
  // 20 pagina's was genoeg toen de hoofdmap tientallen projecten telde; met
  // het volledige archief erin (450+ projectmappen, elk met vaste indeling)
  // werd de listing halverwege afgekapt — en een afgekapte scan zegt dan
  // "deze map is leeg" over mappen die vol staan. De grens blijft bestaan als
  // noodrem, maar ruim boven wat er werkelijk staat.
  const MAX_PAGINAS = 200;
  const prefix = `${root.toLowerCase()}/`;
  const perMap = new Map<string, ProjectMapDetail>();
  let cursor: string | null = null;
  let volledig = false;

  for (let pagina = 0; pagina < MAX_PAGINAS; pagina++) {
    const res: Response = await fetch(
      `${DROPBOX_API_BASE}/files/list_folder${cursor ? "/continue" : ""}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(cursor ? { cursor } : { path: root, recursive: true }),
      }
    );

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (res.status === 409 && body.includes("path/not_found")) {
        return { folders: [], volledig: true };
      }
      throw new Error(`Dropbox listing mislukt (${res.status})`);
    }

    const data = (await res.json()) as {
      entries: { ".tag": string; name: string; path_lower?: string; path_display?: string }[];
      has_more: boolean;
      cursor: string;
    };

    for (const entry of data.entries) {
      const lower = entry.path_lower ?? "";
      if (!lower.startsWith(prefix)) continue;
      const delen = projectDelen(lower.slice(prefix.length).split("/"));
      if (!delen) continue;
      const projectSleutel = delen.sleutel;

      if (!perMap.has(projectSleutel)) {
        const weergave = (entry.path_display ?? entry.name).split("/").filter(Boolean);
        // Alles tot en met de projectmap zelf; wat erbinnen zit valt eraf.
        const tot = weergave.length - delen.binnen.length;
        perMap.set(projectSleutel, {
          bijlageG: false,
          name: weergave[tot - 1] ?? projectSleutel,
          pad: `/${weergave.slice(0, tot).join("/")}`,
          files: 0,
          perSubmap: {},
        });
      }
      const project = perMap.get(projectSleutel)!;

      if (entry[".tag"] !== "file") continue;
      project.files++;
      // binnen = [...submappen, bestandsnaam]; de eerste submap telt.
      const submap = delen.binnen.length > 1 ? delen.binnen[0] : "";
      project.perSubmap[submap] = (project.perSubmap[submap] ?? 0) + 1;
      // Los in de projectmap (geen submap) en met "bijlage g" in de naam: dan
      // ligt de bijlage er, ook als iemand hem hernoemd of ingevuld heeft.
      if (submap === "" && delen.binnen[0]?.toLowerCase().includes("bijlage g")) {
        project.bijlageG = true;
      }
    }

    if (!data.has_more) {
      volledig = true;
      break;
    }
    cursor = data.cursor;
  }

  return { folders: [...perMap.values()], volledig };
}


/**
 * Verplaatst of hernoemt één bestand of map. Bestaat het doel al, dan faalt de
 * aanroep in plaats van stilletjes een "(1)"-kopie te maken — dat gedrag heeft
 * ons eerder duplicaten opgeleverd.
 */
export async function verplaats(accessToken: string, van: string, naar: string): Promise<void> {
  const res = await fetch(`${DROPBOX_API_BASE}/files/move_v2`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from_path: van, to_path: naar, autorename: false }),
  });
  if (res.ok) return;
  const body = await res.text().catch(() => "");
  throw new DropboxApiError(res.status, `Dropbox files/move_v2 failed: ${res.status} ${body}`);
}

/**
 * Kopieert een bestand binnen hetzelfde Dropbox-account. Dropbox doet het
 * zelf, zonder dat er een byte langs onze server gaat — ook bij een clip van
 * honderden megabytes. "bestond" als er op het doel al een bestand staat:
 * nooit overschrijven, want daar kan een origineel staan.
 */
export async function kopieer(accessToken: string, van: string, naar: string): Promise<"gekopieerd" | "bestond"> {
  const res = await dropboxPost(accessToken, "/files/copy_v2", { from_path: van, to_path: naar, autorename: false });
  if (res.ok) return "gekopieerd";
  const body = await res.text().catch(() => "");
  if (res.status === 409 && body.includes("to/conflict")) return "bestond";
  throw new DropboxApiError(res.status, `Dropbox files/copy_v2 failed: ${res.status} ${body}`);
}

/**
 * Een Dropbox-aanroep die bij 429 even wacht en het nog eens probeert.
 *
 * Dropbox staat per namespace maar één schrijfactie tegelijk toe; wie er
 * meerdere tegelijk doet krijgt `too_many_write_operations` terug, met
 * `retry_after` erbij. Dat is geen fout van het verzoek maar een wachtrij, dus
 * wachten en opnieuw — met een oplopende pauze, want `retry_after` is vaak 0.
 */
export async function dropboxPost(
  accessToken: string,
  route: string,
  body: unknown,
  pogingen = 5
): Promise<Response> {
  for (let poging = 1; ; poging++) {
    const res = await fetch(`${DROPBOX_API_BASE}${route}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.status !== 429 || poging >= pogingen) return res;
    const tekst = await res.text().catch(() => "");
    const na = Number(/"retry_after"\s*:\s*(\d+)/.exec(tekst)?.[1] ?? 0);
    await new Promise((r) => setTimeout(r, Math.max(na * 1000, 500 * 2 ** (poging - 1))));
  }
}

/** De retry_after (seconden) uit een 429-melding van Dropbox, of null. */
export function retryAfterUit(tekst: string): number | null {
  const m = /"retry_after"\s*:\s*(\d+)/.exec(tekst);
  return m ? Number(m[1]) : null;
}

export type KopieUitkomst = "gekopieerd" | "bestond" | "bezig" | { fout: string };

/**
 * Veel bestanden in één keer kopiëren: files/copy_batch_v2.
 *
 * Eén batch is voor Dropbox één schrijfactie. Losse copy_v2's tegelijk lopen
 * tegen de schrijfgrens van de namespace aan (429 too_many_write_operations),
 * en achter elkaar duren ze bij honderden foto's te lang voor één functie.
 *
 * De uitkomst per paar, in dezelfde volgorde. Een bestand dat al op het doel
 * staat is "bestond" (autorename uit: nooit een origineel overschrijven of
 * ernaast zetten). Is Dropbox na `maxWachtMs` nog bezig, dan is alles "bezig":
 * de opdracht loopt bij Dropbox gewoon door.
 */
export async function kopieerBatch(
  accessToken: string,
  paren: { van: string; naar: string }[],
  maxWachtMs = 40_000
): Promise<KopieUitkomst[]> {
  if (paren.length === 0) return [];
  const res = await dropboxPost(accessToken, "/files/copy_batch_v2", {
    entries: paren.map((p) => ({ from_path: p.van, to_path: p.naar })),
    autorename: false,
  });
  if (!res.ok) {
    throw new DropboxApiError(res.status, `Dropbox files/copy_batch_v2 failed: ${res.status} ${await res.text().catch(() => "")}`);
  }
  type Regel = { ".tag": string; failure?: unknown };
  let data = (await res.json()) as { ".tag": string; async_job_id?: string; entries?: Regel[] };

  const begin = Date.now();
  while (data[".tag"] === "async_job_id" || data[".tag"] === "in_progress") {
    if (Date.now() - begin > maxWachtMs) return paren.map(() => "bezig" as const);
    await new Promise((r) => setTimeout(r, 1500));
    const check = await dropboxPost(accessToken, "/files/copy_batch/check_v2", {
      async_job_id: data.async_job_id ?? "",
    });
    if (!check.ok) {
      throw new DropboxApiError(check.status, `Dropbox copy_batch/check_v2 failed: ${check.status} ${await check.text().catch(() => "")}`);
    }
    const id = data.async_job_id;
    data = (await check.json()) as typeof data;
    if (!data.async_job_id) data.async_job_id = id;
  }
  if (data[".tag"] === "failed") {
    throw new Error(`Dropbox-kopie mislukte: ${JSON.stringify(data).slice(0, 200)}`);
  }

  return (data.entries ?? []).map((e): KopieUitkomst => {
    if (e[".tag"] === "success") return "gekopieerd";
    const fout = JSON.stringify(e.failure ?? e);
    if (fout.includes("conflict")) return "bestond";
    return { fout: fout.includes("too_many_write_operations") ? "Dropbox had het te druk — probeer de link opnieuw" : `kopiëren mislukt: ${fout.slice(0, 140)}` };
  });
}

export type VerplaatsUitkomst = "verplaatst" | "bezig" | { fout: string };

/**
 * Veel bestanden in één keer verplaatsen of hernoemen: files/move_batch_v2.
 *
 * Zelfde reden als bij kopieerBatch: losse move_v2's achter elkaar kostten
 * ruim een seconde per stuk. Op Herengracht 518 (44 eindfoto's, twee rondes)
 * liep het hernoemen daardoor tegen de twee minuten aan, en gaf het control
 * center het op terwijl Dropbox nog bezig was. Nooit overschrijven
 * (autorename uit); de uitkomst per paar, in dezelfde volgorde.
 */
export async function verplaatsBatch(
  accessToken: string,
  paren: { van: string; naar: string }[],
  maxWachtMs = 45_000
): Promise<VerplaatsUitkomst[]> {
  /*
    Met herhaling bij "te veel schrijfacties". Dropbox geeft dat (429 of
    too_many_write_operations per regel) zodra er in hetzelfde account iets
    anders tegelijk schrijft — de 360-agent die een rondgang vrijgeeft, een
    upload. Op 15 oktober bleven zo zeven 360's van Gustav Mahlerlaan onder hun
    tijdelijke naam ".hernoem-…" staan: stap 2 werd geweigerd, en het
    terugzetten ook. Zo'n weigering is tijdelijk; even wachten en dezelfde
    regels opnieuw is het hele antwoord.
  */
  const uit: VerplaatsUitkomst[] = paren.map(() => ({ fout: "niet geprobeerd" }));
  let open = paren.map((_, i) => i);
  const pauzes = [1500, 4000, 8000];
  for (let poging = 0; open.length > 0; poging++) {
    let ronde: VerplaatsUitkomst[];
    try {
      ronde = await verplaatsBatchEenmaal(accessToken, open.map((i) => paren[i]), maxWachtMs);
    } catch (err) {
      if (!isTeVeelSchrijven(err) || poging >= pauzes.length) throw err;
      await new Promise((r) => setTimeout(r, pauzes[poging]));
      continue;
    }
    const opnieuw: number[] = [];
    open.forEach((i, j) => {
      uit[i] = ronde[j];
      const u = ronde[j];
      if (typeof u === "object" && /too_many_write_operations/.test(u.fout)) opnieuw.push(i);
    });
    if (opnieuw.length === 0 || poging >= pauzes.length) break;
    await new Promise((r) => setTimeout(r, pauzes[poging]));
    open = opnieuw;
  }
  return uit;
}

export function isTeVeelSchrijven(err: unknown): boolean {
  if (err instanceof DropboxApiError && err.status === 429) return true;
  return err instanceof Error && /too_many_write_operations|too_many_requests/.test(err.message);
}

async function verplaatsBatchEenmaal(
  accessToken: string,
  paren: { van: string; naar: string }[],
  maxWachtMs: number
): Promise<VerplaatsUitkomst[]> {
  if (paren.length === 0) return [];
  const res = await dropboxPost(accessToken, "/files/move_batch_v2", {
    entries: paren.map((p) => ({ from_path: p.van, to_path: p.naar })),
    autorename: false,
    allow_ownership_transfer: false,
  });
  if (!res.ok) {
    throw new DropboxApiError(res.status, `Dropbox files/move_batch_v2 failed: ${res.status} ${await res.text().catch(() => "")}`);
  }
  type Regel = { ".tag": string; failure?: unknown };
  let data = (await res.json()) as { ".tag": string; async_job_id?: string; entries?: Regel[] };
  const id = data.async_job_id;
  const begin = Date.now();
  while (data[".tag"] === "async_job_id" || data[".tag"] === "in_progress") {
    if (Date.now() - begin > maxWachtMs) return paren.map(() => "bezig" as const);
    await new Promise((r) => setTimeout(r, 1000));
    const check = await dropboxPost(accessToken, "/files/move_batch/check_v2", { async_job_id: id ?? "" });
    if (!check.ok) {
      throw new DropboxApiError(check.status, `Dropbox move_batch/check_v2 failed: ${check.status} ${await check.text().catch(() => "")}`);
    }
    data = (await check.json()) as typeof data;
  }
  if (data[".tag"] === "failed") throw new Error(`Dropbox kon niet verplaatsen: ${JSON.stringify(data).slice(0, 200)}`);
  return (data.entries ?? []).map((e): VerplaatsUitkomst =>
    e[".tag"] === "success" ? "verplaatst" : { fout: `verplaatsen mislukt: ${JSON.stringify(e.failure ?? e).slice(0, 140)}` }
  );
}

/**
 * Bestanden naar de prullenbak van Dropbox: files/delete_batch.
 *
 * Eén schrijfactie, net als bij kopiëren. Verwijderd is bij Dropbox niet weg:
 * het staat nog in "Verwijderde bestanden" en is terug te zetten.
 */
export async function verwijderBatch(
  accessToken: string,
  paden: string[],
  maxWachtMs = 40_000
): Promise<{ verwijderd: number; bezig: boolean; mislukt: number }> {
  if (paden.length === 0) return { verwijderd: 0, bezig: false, mislukt: 0 };
  const res = await dropboxPost(accessToken, "/files/delete_batch", { entries: paden.map((path) => ({ path })) });
  if (!res.ok) {
    throw new DropboxApiError(res.status, `Dropbox files/delete_batch failed: ${res.status} ${await res.text().catch(() => "")}`);
  }
  type Regel = { ".tag": string };
  let data = (await res.json()) as { ".tag": string; async_job_id?: string; entries?: Regel[] };
  const id = data.async_job_id;
  const begin = Date.now();
  while (data[".tag"] === "async_job_id" || data[".tag"] === "in_progress") {
    if (Date.now() - begin > maxWachtMs) return { verwijderd: 0, bezig: true, mislukt: 0 };
    await new Promise((r) => setTimeout(r, 1500));
    const check = await dropboxPost(accessToken, "/files/delete_batch/check", { async_job_id: id ?? "" });
    if (!check.ok) {
      throw new DropboxApiError(check.status, `Dropbox delete_batch/check failed: ${check.status} ${await check.text().catch(() => "")}`);
    }
    data = (await check.json()) as typeof data;
  }
  if (data[".tag"] === "failed") throw new Error(`Dropbox kon niet verwijderen: ${JSON.stringify(data).slice(0, 200)}`);
  const regels = data.entries ?? [];
  const verwijderd = regels.filter((r) => r[".tag"] === "success").length;
  return { verwijderd, bezig: false, mislukt: regels.length - verwijderd };
}

/** Wat er achter een deellink zit. `pad` alleen als de link naar iets in dit account wijst. */
export interface LinkInhoud {
  soort: "file" | "folder";
  naam: string;
  pad: string | null;
}

export async function leesDeellink(accessToken: string, url: string): Promise<LinkInhoud> {
  const res = await fetch(`${DROPBOX_API_BASE}/sharing/get_shared_link_metadata`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new DropboxApiError(res.status, `Dropbox get_shared_link_metadata failed: ${res.status} ${body}`);
  }
  const data = (await res.json()) as { ".tag": string; name: string; path_lower?: string };
  return { soort: data[".tag"] === "folder" ? "folder" : "file", naam: data.name, pad: data.path_lower ?? null };
}

/** Een externe bestandslink als directe download, voor save_url. */
export function directeDownload(url: string): string {
  return toDirectDownloadUrl(url);
}

export interface ArchiveerUitkomst {
  archief: string;
  /** Dropbox is nog aan het verplaatsen. Geen fout: de opdracht staat, en een
      volgende ronde ziet vanzelf dat de mappen weg zijn uit de hoofdmap. */
  bezig: boolean;
  verplaatst: string[];
  overgeslagen: { pad: string; reden: string }[];
  mislukt: { pad: string; reden: string }[];
}

/**
 * Zet afgeronde projectmappen in de archiefmap onder dezelfde hoofdmap.
 *
 * Waarom dit bestaat: "Automatie Energielabels" hoort te laten zien waar nog
 * aan gewerkt wordt. Met een paar honderd afgeronde adressen ertussen is dat
 * niet meer te lezen, en dan gaat iemand handmatig slepen — precies de rommel
 * die de automatisering moest voorkomen.
 *
 * Verplaatsen is veilig voor de deel-links in ClickUp: Dropbox hangt zo'n link
 * aan de map zelf en niet aan het pad. En de app blijft de map vinden, want
 * findProjectFolder kijkt ook in het archief.
 *
 * Alleen mappen die er echt staan, direct onder de hoofdmap. Een pad uit een
 * verouderde kopie van de mappenlijst wordt overgeslagen en niet gegokt.
 */
export async function archiveerProjectmappen(
  accessToken: string,
  root: string,
  paden: string[],
  opties: { droog?: boolean; terug?: boolean; maand?: string } = {}
): Promise<ArchiveerUitkomst> {
  // Met een maand gaat het in de maandmap van het archief ("Afgerond/2026-10 Oktober").
  const maand = opties.maand && isMaandMap(opties.maand) ? opties.maand.trim() : null;
  const archief = maand ? `${root}/${ARCHIEF_MAP}/${maand}` : `${root}/${ARCHIEF_MAP}`;
  // Dezelfde verplaatsing, andere kant op. Terughalen is niet zeldzaam: een
  // map die op de verkeerde grond is gearchiveerd (bv. een status die toch
  // niet als afgerond telt) hoort terug te kunnen zonder handwerk in Dropbox.
  /*
    Waar de map nu staat. Bij een maand ook direct in het archief zelf: een
    project dat vóór de maandindeling al in "Afgerond" was gezet en nu pas
    afgesloten wordt, hoort in de maand van afsluiten — anders blijft het
    tussen het oude archief staan (Oudezijds Kolk 1 T, 13-10-2026).
  */
  const vanMappen = opties.terug ? [archief] : maand ? [root, `${root}/${ARCHIEF_MAP}`] : [root];
  const overgeslagen: { pad: string; reden: string }[] = [];
  const mislukt: { pad: string; reden: string }[] = [];

  // De echte mappen ophalen: de naam in Dropbox is leidend, niet het pad dat de
  // aanroeper meestuurt. Scheelt gedoe met hoofdletters en oude statusbolletjes.
  const bestaand = new Map<string, string>();
  for (const vanMap of vanMappen) {
    let cursor: string | null = null;
    for (;;) {
      const res: Response = await fetch(
        `${DROPBOX_API_BASE}/files/list_folder${cursor ? "/continue" : ""}`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
          body: JSON.stringify(cursor ? { cursor } : { path: vanMap, recursive: false }),
        }
      );
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        // Nog geen archiefmap: dan valt er ook niets terug te halen.
        if (res.status === 409 && body.includes("path/not_found")) break;
        throw new DropboxApiError(res.status, `Dropbox list_folder failed: ${res.status} ${body}`);
      }
      const data = (await res.json()) as {
        entries: { ".tag": string; name: string; path_display?: string; path_lower?: string }[];
        cursor: string;
        has_more: boolean;
      };
      for (const entry of data.entries) {
        if (entry[".tag"] !== "folder") continue;
        if (entry.name.toLowerCase() === ARCHIEF_MAP.toLowerCase() || isMaandMap(entry.name)) continue;
        bestaand.set(
          (entry.path_lower ?? `${vanMap}/${entry.name}`.toLowerCase()),
          entry.path_display ?? `${vanMap}/${entry.name}`
        );
      }
      if (!data.has_more) break;
      cursor = data.cursor;
    }
  }

  const teVerplaatsen: { van: string; naar: string }[] = [];
  for (const pad of paden) {
    const echt = bestaand.get(pad.toLowerCase());
    if (!echt) {
      overgeslagen.push({
        pad,
        reden: opties.terug
          ? "staat niet (meer) in het archief"
          : "staat niet (meer) direct onder de hoofdmap",
      });
      continue;
    }
    const naam = echt.slice(echt.lastIndexOf("/") + 1);
    teVerplaatsen.push({ van: echt, naar: `${opties.terug ? root : archief}/${naam}` });
  }

  if (opties.droog || teVerplaatsen.length === 0) {
    return { archief, bezig: false, verplaatst: teVerplaatsen.map((t) => t.van), overgeslagen, mislukt };
  }

  if (!opties.terug) await createFolder(accessToken, archief);

  /* In batches naar Dropbox: honderd losse move-aanroepen lopen tegen
     "too_many_write_operations" aan, en dan is de helft verplaatst. */
  const verplaatst: string[] = [];
  const GROOTTE = 100;
  for (let i = 0; i < teVerplaatsen.length; i += GROOTTE) {
    const groep = teVerplaatsen.slice(i, i + GROOTTE);
    const start = await fetch(`${DROPBOX_API_BASE}/files/move_batch_v2`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        entries: groep.map((t) => ({ from_path: t.van, to_path: t.naar })),
        autorename: false,
      }),
    });
    if (!start.ok) {
      const body = await start.text().catch(() => "");
      throw new DropboxApiError(start.status, `Dropbox move_batch_v2 failed: ${start.status} ${body}`);
    }

    type Antwoord = {
      ".tag": string;
      async_job_id?: string;
      entries?: { ".tag": string; failure?: unknown }[];
    };

    const eerste = (await start.json()) as Antwoord;
    let klaar: Antwoord | null = eerste[".tag"] === "complete" ? eerste : null;
    const jobId = eerste.async_job_id ?? null;

    /*
      Dropbox doet dit asynchroon zodra het er meer dan een handvol zijn, en
      antwoordt dan "in_progress" — niet nog een keer "async_job_id". Op dat
      onderscheid liep de eerste versie stuk: hij stopte na één ronde en meldde
      een mislukking terwijl Dropbox gewoon aan het werk was.
    */
    for (let poging = 0; jobId && !klaar && poging < 130; poging++) {
      await new Promise((r) => setTimeout(r, 2000));
      const check = await fetch(`${DROPBOX_API_BASE}/files/move_batch/check_v2`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ async_job_id: jobId }),
      });
      if (!check.ok) {
        const body = await check.text().catch(() => "");
        throw new DropboxApiError(check.status, `Dropbox move_batch/check_v2 failed: ${check.status} ${body}`);
      }
      const stand = (await check.json()) as Antwoord;
      if (stand[".tag"] === "complete") klaar = stand;
    }

    if (!klaar?.entries) {
      // Nog niet af binnen onze tijd. De opdracht staat bij Dropbox en loopt
      // door; melden dat het loopt is eerlijker dan een fout opwerpen.
      return { archief, bezig: true, verplaatst, overgeslagen, mislukt };
    }

    klaar.entries.forEach((regel, k) => {
      if (regel[".tag"] === "success") verplaatst.push(groep[k].van);
      else mislukt.push({ pad: groep[k].van, reden: JSON.stringify(regel.failure ?? regel).slice(0, 200) });
    });
  }

  return { archief, bezig: false, verplaatst, overgeslagen, mislukt };
}

/**
 * Zet statussleutels die nog het archiefpad bevatten om naar de hoofdmap.
 *
 * Eenmalig nodig na de overgang naar statusVeld(): de sleutels die vóór het
 * archiveren geschreven zijn staan goed, maar alles wat ná een verhuizing is
 * bijgewerkt kreeg ".../Afgerond/<adres>" als veld. Die zouden anders
 * onvindbaar blijven. Idempotent — een tweede ronde vindt niets meer.
 */
export async function herstelStatusSleutels(): Promise<{ verplaatst: number; gelijk: number }> {
  const redis = getOptionalRedis();
  if (!redis) return { verplaatst: 0, gelijk: 0 };

  const alles = (await redis.hgetall(STATUS_HASH).catch(() => ({}))) as Record<string, string>;
  const merk = `/${ARCHIEF_MAP.toLowerCase()}/`;
  let verplaatst = 0;
  let gelijk = 0;

  for (const [veld, waarde] of Object.entries(alles)) {
    if (!veld.includes(merk)) continue;
    const nieuw = veld.replace(merk, "/");
    if (nieuw === veld) continue;
    // Staat er al een sleutel op de goede plek, dan wint die: die is door een
    // latere ronde geschreven en weet dus meer.
    if (alles[nieuw] !== undefined) {
      gelijk++;
    } else {
      await redis.hset(STATUS_HASH, nieuw, waarde).catch(() => {});
      verplaatst++;
    }
    await redis.hdel(STATUS_HASH, veld).catch(() => {});
  }
  return { verplaatst, gelijk };
}

// ---------------------------------------------------------------------------
// Eén projectmap volledig uitlezen
// ---------------------------------------------------------------------------

export interface MapBestand {
  /** Pad binnen de projectmap, in de schrijfwijze van Dropbox zelf. */
  pad: string;
  naam: string;
  grootte: number;
  id: string;
  /** Wanneer Dropbox het bestand binnenkreeg (ISO), voor zover bekend. */
  gewijzigd?: string;
  /**
   * De inhoudshash die Dropbox zelf bijhoudt (hex). Twee bestanden met dezelfde
   * hash zijn byte voor byte gelijk, ook onder een andere naam of in een andere
   * map; het control center gebruikt dat om dubbele foto's te vinden.
   */
  inhoudshash?: string;
}

export interface MapInhoud {
  /** Het Dropbox-id van de projectmap zelf ("id:..."). Hiermee blijft de
      koppeling staan als de map naar Afgerond verhuist. */
  id: string;
  /** Het pad zoals het nú is. */
  pad: string;
  bestanden: MapBestand[];
  /** Ook de lege mappen: het verschil tussen "map bestaat maar is leeg" en
      "map bestaat niet" is precies wat een controle wil weten. */
  mappen: string[];
}

/**
 * De volledige inhoud van één projectmap, tot de laatste pagina.
 *
 * Waarom naast listFilePathsRecursive: die slaat mapregels over en geeft alles
 * in kleine letters terug. Voor een controle is dat allebei fataal — een lege
 * VABI-map is dan onzichtbaar, en een bestand dat met zijn eigen schrijfwijze
 * teruggeschreven moet worden is niet meer te reconstrueren.
 *
 * Er wordt doorgepagineerd tot has_more onwaar is. Afkappen zou "ontbreekt"
 * opleveren over onderdelen die er wél zijn, en daarna zou het aanvullen ze
 * dubbel neerzetten — precies wat een tweede klik niet mag doen.
 */
export async function leesProjectmap(
  accessToken: string,
  padOfId: string,
  opties: { diep?: boolean } = {}
): Promise<MapInhoud> {
  // diep: false leest alleen wat er direct in de map staat. Voor een lijst van
  // submappen (de makelaars onder Presets) is dat één aanroep in plaats van
  // een listing door alle projecten eronder.
  const recursive = opties.diep !== false;
  const meta = await getMetadata(accessToken, padOfId);
  if (!meta || meta[".tag"] !== "folder") {
    throw new DropboxApiError(404, `Geen map gevonden op ${padOfId}`);
  }
  const pad = (meta.path_display ?? meta.path_lower ?? padOfId) as string;
  const id = (meta.id ?? "") as string;
  const prefix = `${pad.toLowerCase()}/`;

  const bestanden: MapBestand[] = [];
  const mappen: string[] = [];
  let cursor: string | null = null;

  for (;;) {
    const res: Response = await fetch(
      `${DROPBOX_API_BASE}/files/list_folder${cursor ? "/continue" : ""}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        // Op id zoeken mag bij de eerste aanroep ook, maar het pad is
        // leesbaarder in de logs en we hebben hem hierboven toch al opgehaald.
        body: JSON.stringify(cursor ? { cursor } : { path: pad, recursive }),
      }
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (res.status === 409 && body.includes("path/not_found")) break;
      throw new DropboxApiError(res.status, `Dropbox list_folder failed: ${res.status} ${body}`);
    }

    const data = (await res.json()) as {
      entries: {
        ".tag": string;
        id?: string;
        name?: string;
        size?: number;
        path_lower?: string;
        path_display?: string;
        server_modified?: string;
        content_hash?: string;
      }[];
      cursor: string;
      has_more: boolean;
    };

    for (const entry of data.entries) {
      const lower = entry.path_lower ?? "";
      if (!lower.startsWith(prefix)) continue;
      const vol = entry.path_display ?? entry.path_lower ?? "";
      const relatief = vol.slice(pad.length + 1);
      if (!relatief) continue;
      if (entry[".tag"] === "folder") {
        mappen.push(relatief);
      } else if (entry[".tag"] === "file") {
        bestanden.push({
          pad: relatief,
          naam: entry.name ?? relatief.split("/").pop() ?? relatief,
          grootte: Number(entry.size) || 0,
          id: entry.id ?? "",
          gewijzigd: entry.server_modified,
          inhoudshash: entry.content_hash,
        });
      }
    }

    if (!data.has_more) break;
    cursor = data.cursor;
  }

  return { id, pad, bestanden, mappen };
}
