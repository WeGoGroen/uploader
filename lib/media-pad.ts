import { sanitizePathSegment } from "@/lib/dropbox";
import { ARCHIEF_MAP } from "@/lib/dropbox";

/**
 * Welke plekken onder "Automatie Media" een machine mag beschrijven.
 *
 * Apart van de route zodat deze grenzen te testen zijn zonder Dropbox erbij te
 * halen. Ze zijn het hele punt van /api/intern/media-plaatsen: die route deelt
 * een uploadlink uit aan het control center, en een link is een schrijfrecht op
 * precies dat ene pad. Wordt er hier te ruim gedacht, dan is het dienst-token
 * een schrijfrecht op de hele Dropbox geworden.
 */

export const MEDIA_HOOFDMAP = "Automatie Media";

/**
 * De submappen waar uitvoer heen mag, met de naam erbij.
 *
 * Een vaste lijst en geen vrij veld. Met een vrij `submap` zou "../.." of een
 * willekeurig pad de projectmap uit lopen, en dan controleert de route wel
 * wélk adres maar niet meer wáár binnen dat adres.
 *
 * "out/Omgevingsfoto's" is voor de omgevingsfoto's die het control center bij
 * een adres zet: kopieën uit de Master B-roll Library, al bewerkt, dus bij de
 * oplevering en niet bij de bewerker.
 *
 * "OUT/Photo's" is de tegenhanger van OUT/360 voor de fotografie: de Foto Edit
 * Agent in het control center stuurt elke shoot door Imagen AI en zet de
 * bewerkte JPEG's daar neer. Let op de schrijfwijze — Photo's, met Ph — want zo
 * heet de map die de uploader zelf aanmaakt naast In/Raw/Photo's. Zonder deze
 * regel liep die keten helemaal door tot de laatste meter en bleven negen
 * bewerkte foto's bij Imagen staan met "submap moet een van OUT/360,
 * OUT/360/review, out/Omgevingsfoto's zijn".
 *
 * "OUT/_controle/Photo's" bewaart de versie die Imagen afleverde zodra iemand
 * een foto in het control center bijwerkt (belichting, kleur, …). De bijgewerkte
 * versie overschrijft OUT/Photo's; zonder dit origineel zou elke volgende
 * aanpassing een bewerking op een bewerking zijn, en "herstellen" onmogelijk.
 * Buiten OUT/Photo's om dezelfde reden als OUT/_controle/360: de deellink van de
 * klant neemt submappen mee.
 *
 * "OUT/_controle/Broersma …" zijn de drie kolommen van Broersma EDIT in het
 * control center (Klassiek, Generatief, Zonlicht (AI)): een eigen kleuredit
 * naast die van Imagen, om te vergelijken voor er iets naar de klant gaat.
 * Onder OUT/_controle om dezelfde reden als de andere controlemappen: de
 * deellink van de klant neemt submappen van OUT/Photo's mee. Zonder deze regels
 * zette het control center ze als "<naam> - Broersma Klassiek.jpg" in
 * OUT/_controle/Photo's, tussen de bewaarde versies van Imagen.
 *
 * "OUT/Video" is de uitvoermap van de Video Edit Agent in het control center:
 * die monteert de clips uit In/Raw/Video automatisch en zet de video hier neer.
 * Het is de enige submap waar een video in mag, en er mag daar niets anders in
 * — zie `magInSubmap` hieronder.
 *
 * Alles onder de uitvoermap: dat is in deze mappenstructuur de afgesproken
 * scheiding tussen wat de opnemer aanlevert (In/Raw) en wat de bewerking
 * oplevert (OUT). De agent mag nooit in de invoermap schrijven — daar staan de
 * originelen, en die moeten overleven zodat een patch die tegenvalt opnieuw te
 * maken is.
 */
export const MEDIA_SUBMAPPEN = [
  "OUT/360",
  "OUT/360/review",
  "OUT/_controle/360",
  "OUT/Photo's",
  "OUT/_controle/Photo's",
  "OUT/Video",
  // De staande clips voor social media (teaser, flits-teaser, reel) in een
  // eigen map binnen de uitkomstenmap, zodat ze niet tussen de video's staan.
  // Wel onder OUT/Video: de deellink van de klant neemt ze dan mee.
  "OUT/Video/Social Media Reels/video's",
  "OUT/_controle/Video",
  "OUT/_controle/Broersma Klassiek",
  "OUT/_controle/Broersma Generatief",
  "OUT/_controle/Broersma Zonlicht (AI)",
  // De oplevering van Broersma EDIT: per foto de beste versie, genummerd in de
  // volgorde van de rondgang ("01 Adres - Gevel.jpg"). Zie businesscontrolcenter
  // lib/media/broersma/oplevering.ts.
  "OUT/Oplevering",
  "out/Omgevingsfoto's",
] as const;

/**
 * De wachtmap van de 360-eindcontrole, en waar een goedgekeurd bestand heen gaat.
 *
 * Tot 1 oktober zette de nadiragent elk resultaat meteen in OUT/360 en keurde
 * hij het daarna pas. Wie de map opende zag dus ook wat nog nagekeken werd, of
 * wat later werd afgekeurd — op Woestduin en Mary van der Sluis stonden zo
 * nadirs met een verzonnen kleed tussen het goede werk. Nu landt het resultaat
 * eerst hier, en schuift het pas door na een goedkeuring (van de agent of van
 * iemand met de hand), via /api/intern/media-vrijgeven.
 *
 * Buiten OUT/360 en niet als submap ervan: een deellink van OUT/360 neemt zijn
 * submappen mee, en dan zou de klant de wachtmap gewoon kunnen openen.
 */
export const CONTROLE_SUBMAP = "OUT/_controle/360";
export const VRIJGEGEVEN_SUBMAP = "OUT/360";

export type MediaSubmap = (typeof MEDIA_SUBMAPPEN)[number];

/**
 * Waar ruw materiaal heen mag — een aparte lijst, met opzet.
 *
 * De regel hierboven zegt: de agent mag nooit in de invoermap schrijven, want
 * daar staan de originelen en die moeten een tegenvallende patch overleven.
 * Die regel blijft staan. Wat erbij komt is een andere actor: een mens die op
 * het portaal een shoot aanlevert. Die zet juist originelen neer, en heeft
 * daarvoor de invoermap nodig.
 *
 * Twee lijsten en niet één ruimere, omdat het verschil tussen die twee actoren
 * het hele punt is. Zou "In/Raw/360" bij MEDIA_SUBMAPPEN komen, dan mag de
 * nadir-agent er vanaf dat moment ook in, en dan is de bescherming van de
 * originelen stilletjes weg — precies het soort verruiming waar niemand een
 * melding van krijgt.
 */
export const AANLEVER_SUBMAPPEN = ["In/Raw/360", "In/Raw/Video", "In/Raw/Photo's"] as const;

export type AanleverSubmap = (typeof AANLEVER_SUBMAPPEN)[number];

/** Wie er schrijft, en dus welke lijst geldt. */
export type Schrijfsoort = "oplevering" | "aanlevering";

/** Wat de nadirmodule kan opleveren. Bewust dezelfde lijst als de leeskant
    daar: schrijft hij iets anders weg, dan klopt er iets niet en is weigeren
    beter dan het ergens neerzetten. */
const BEELD = /\.(jpe?g|png|tiff?|webp|insp|heic|heif)$/i;

/**
 * Camera-RAW, alleen voor de invoermap van de fotografie.
 *
 * De Foto Edit Agent in het control center stuurt wat hier landt door Imagen
 * AI, en Imagen werkt het liefst op RAW. Een RAW is geen uitvoer van welke
 * agent dan ook, dus hij hoort niet bij BEELD: dan kon de nadir-agent er ook
 * een in OUT/360 zetten. Dezelfde lijst als `RAW` in lib/media/imagen/formaten.ts
 * van het control center — staat hij hier krapper, dan weigert de uploadpagina
 * daar foto's die de agent wél had verwerkt.
 */
const RAW = /\.(cr2|cr3|crw|nef|nrw|arw|srf|sr2|raf|orf|rw2|dng|pef|srw|erf|mrw|3fr|fff|iiq|mos|mef|dcr|kdc|x3f|gpr)$/i;

/** De invoermap van de fotografie: daar mag naast gewoon beeld ook RAW in. */
const FOTO_INVOER = "in/raw/photo's";

/**
 * Een 360-video van een Insta360. Mag alleen als aanlevering in In/Raw/360
 * staan, naast de panorama's van dezelfde rondgang; de nadir-agent leest hem
 * niet (die neemt alleen beeld), maar zo raakt hij niet zoek in de Video-map,
 * waar de montage hem als gewone clip zou meenemen.
 */
const VIDEO_360 = /\.insv$/i;

/**
 * Een DNG-panorama, alleen als aanlevering in In/Raw/360.
 *
 * Gestitchte rondgangen komen ook als DNG binnen (Kandao 360 Studio,
 * Insta360 Studio, Lightroom). De nadir-agent in het control center ontwikkelt
 * ze zelf tot JPEG (lib/media/nadir/dng.ts) en Media → Uploaden daar stuurt
 * elke DNG naar 360 — zonder deze regel werd de kopie hier geweigerd met
 * "past niet in In/Raw/360". Niet bij BEELD: een DNG is geen uitvoer, dus in
 * OUT/360 hoort hij nooit.
 */
const DNG_360 = /\.dng$/i;

/** Wat de videomontage oplevert. Alleen in OUT/Video — zie magInSubmap. */
const VIDEO = /\.(mp4|mov)$/i;

/**
 * De submappen waar video in hoort: de opgeleverde montage, en de clips die
 * een collega via het Business Control Center aanlevert (Media → Video →
 * Video uploaden). Daarnaast OUT/_controle/Video: een lichte 1080p-kopie van
 * de montage, om in het control center vloeiend af te spelen — buiten OUT/Video,
 * zodat de klant via de deellink alleen de echte video ziet. In geen van deze
 * mappen mag een beeld, en nergens anders video.
 */
const VIDEO_SUBMAPPEN = ["out/video", "out/video/social media reels/video's", "out/_controle/video", "in/raw/video"];

/**
 * Is dit een projectmap onder de mediahoofdmap?
 *
 * Zelfde vorm als isProjectmap in bestand-plaatsen, met dezelfde reden voor de
 * archieftak: een map die net naar "Afgerond" verhuisd is, houdt werk dat er
 * nog aan kwam, en dat mag niet in een tweede map naast de echte belanden.
 */
export function isMediaProjectmap(pad: string): boolean {
  if (!pad.startsWith(`/${MEDIA_HOOFDMAP}/`) || pad.includes("..") || pad.endsWith("/")) return false;
  const delen = pad.split("/").filter(Boolean);
  /*
    Hoofdletterongevoelig vergelijken, want Dropbox is dat ook.

    Dit stond precies omgekeerd. "/Automatie Media/afgerond" werd als adresmap
    geaccepteerd — het archief zelf, waar nooit iets in hoort te ontstaan —
    terwijl "/Automatie Media/afgerond/Dam 5" werd geweigerd, een echt
    gearchiveerd adres. Beide keren omdat de vergelijking op de schrijfwijze
    lette en Dropbox dat niet doet: voor Dropbox is "afgerond" diezelfde map.
  */
  const archief = (deel: string) => deel.toLowerCase() === ARCHIEF_MAP.toLowerCase();
  // ["Automatie Media", "<adres>"] of ["Automatie Media", "Afgerond", "<adres>"]
  if (delen.length === 2) return !archief(delen[1]);
  if (delen.length === 3) return archief(delen[1]);
  return false;
}

/**
 * Hoofdletterongevoelig, om dezelfde reden als bij de archiefmap hierboven:
 * voor Dropbox zijn "out/360" en "OUT/360" dezelfde map.
 *
 * Dat is hier meer dan netjes zijn. De schrijfwijze van deze mappen is net
 * veranderd, en de twee kanten — het control center en deze route — rollen
 * niet op hetzelfde moment uit. Op de letter vergelijken zou betekenen dat er
 * tussen die twee uitrollen in bestanden geweigerd worden die gewoon naar de
 * goede map hadden gemoeten.
 */
export function isMediaSubmap(submap: string): submap is MediaSubmap {
  return (MEDIA_SUBMAPPEN as readonly string[]).some(
    (m) => m.toLowerCase() === submap.toLowerCase()
  );
}

/** Hetzelfde, voor de aanleverkant. Zie AANLEVER_SUBMAPPEN voor waarom dit een
    eigen functie is en geen tweede tak in de bovenstaande. */
export function isAanleverSubmap(submap: string): submap is AanleverSubmap {
  return (AANLEVER_SUBMAPPEN as readonly string[]).some(
    (m) => m.toLowerCase() === submap.toLowerCase()
  );
}

/**
 * De bestandsnaam zoals hij in Dropbox komt te staan, of null als hij niet mag.
 *
 * `sanitizePathSegment` eerst, en dán pas de extensie beoordelen: anders zou
 * "vloer.jpg/../geheim.pdf" door de extensiecontrole glippen op de ".pdf" die
 * er na het opschonen niet eens meer staat.
 */
export function mediaBestandsnaam(ruw: string, submap = ""): string | null {
  const naam = sanitizePathSegment(ruw);
  if (naam.length < 5 || naam.length > 180) return null;
  if (!magInSubmap(naam, submap)) return null;
  return naam;
}

/**
 * Beeld waar beeld hoort, video waar video hoort.
 *
 * Twee lijsten in plaats van één ruimere: kwam .mp4 gewoon bij BEELD, dan kon
 * de nadir-agent vanaf dat moment ook een video in OUT/360 zetten, en de
 * montage een foto in OUT/Video. Geen van beide is ooit de bedoeling, en een
 * verruiming die niemand opmerkt is precies wat deze grenzen moeten voorkomen.
 */
export function magInSubmap(naam: string, submap: string): boolean {
  const map = submap.toLowerCase();
  if (VIDEO_SUBMAPPEN.includes(map)) return VIDEO.test(naam);
  if (map === FOTO_INVOER) return BEELD.test(naam) || RAW.test(naam);
  if (map === "in/raw/360") return BEELD.test(naam) || VIDEO_360.test(naam) || DNG_360.test(naam);
  return BEELD.test(naam);
}

/** Het volledige pad, of null als een van de drie delen niet deugt. */
export function mediaDoelPad(
  projectmap: string,
  submap: string,
  bestandsnaam: string,
  soort: Schrijfsoort = "oplevering"
): string | null {
  // "oplevering" als standaard, zodat elke bestaande aanroep precies blijft
  // doen wat hij deed. Wie ruw materiaal wil neerzetten moet dat expliciet
  // zeggen — dat is geen formaliteit maar de plek waar die keuze zichtbaar is.
  const mag = soort === "aanlevering" ? isAanleverSubmap(submap) : isMediaSubmap(submap);
  if (!isMediaProjectmap(projectmap) || !mag) return null;
  const naam = mediaBestandsnaam(bestandsnaam, submap);
  if (!naam) return null;
  return `${projectmap}/${submap}/${naam}`;
}

/**
 * Van de wachtmap naar de uitvoermap: de twee paden, of null als het niet mag.
 *
 * Eén vast paar en geen vrije van/naar. Een verplaatsing met vrije paden is
 * een schrijf- én wisrecht op elke map onder Automatie Media; deze kan alleen
 * dit ene ding: een gekeurd bestand onder dezelfde naam één map opschuiven,
 * binnen hetzelfde adres.
 */
export function mediaVrijgeefPaden(
  projectmap: string,
  bestandsnaam: string
): { van: string; naar: string } | null {
  const van = mediaDoelPad(projectmap, CONTROLE_SUBMAP, bestandsnaam);
  const naar = mediaDoelPad(projectmap, VRIJGEGEVEN_SUBMAP, bestandsnaam);
  if (!van || !naar) return null;
  return { van, naar };
}

/**
 * De mappen waarin een machine bestanden mag hernoemen: de uitvoer van de
 * fotografie en van de 360's. In OUT/Photo's zet het control center de
 * eindfoto's om naar "<adres> - <ruimte> <nummer>.jpg" zodra bekend is wat
 * erop staat; in OUT/360 geeft de naamknop op de 360-projectpagina de
 * rondgangen "<tekst> 1.jpg", "<tekst> 2.jpg", …
 *
 * Een eigen, korte lijst en geen hergebruik van MEDIA_SUBMAPPEN. OUT/360 mag
 * alleen omdat het control center na het hernoemen zelf het nieuwe pad in
 * nadir_patches.uit_pad zet — anders vond de nadir-agent zijn resultaat niet
 * meer terug. OUT/_controle/360 sinds 20 oktober ook: het control center levert
 * een 360-pand nu in één keer op — eerst alles gekeurd en op naam in de
 * wachtmap, pas daarna samen naar OUT/360 met de deellink. De namen worden dus
 * in de wachtmap gezet, en media-vrijgeven neemt ze daarna onder die naam mee.
 * OUT/Video niet, daar vindt de
 * video-agent zijn werk aan de naam terug. En nooit in de invoermap — daar
 * staan de originelen onder de naam van de camera.
 *
 * OUT/_controle/Photo's en de Broersma-kolommen wel: daar staan versies van
 * dezelfde eindfoto's (Imagens bewaarde origineel, de kleuredits van Broersma
 * EDIT), en die moeten de nieuwe naam volgen. Zonder dat stond op Leidsekade
 * 70H (19 oktober) "Keuken 2.jpg" in OUT/Photo's naast "_DSC3188 - Broersma
 * Klassiek.jpg" in de controlemap, en wist niemand meer welke bij welke hoorde.
 */
export const HERNOEM_SUBMAPPEN = [
  "OUT/Photo's",
  "OUT/360",
  "OUT/_controle/360",
  "OUT/_controle/Photo's",
  "OUT/_controle/Broersma Klassiek",
  "OUT/_controle/Broersma Generatief",
  "OUT/_controle/Broersma Zonlicht (AI)",
] as const;

/** Van en naar binnen dezelfde map, of null als een van de delen niet deugt. */
export function mediaHernoemPaden(
  projectmap: string,
  submap: string,
  van: string,
  naar: string
): { van: string; naar: string } | null {
  if (!HERNOEM_SUBMAPPEN.some((m) => m.toLowerCase() === submap.toLowerCase())) return null;
  const a = mediaDoelPad(projectmap, submap, van);
  const b = mediaDoelPad(projectmap, submap, naar);
  if (!a || !b) return null;
  // Na het opschonen moet de naam dezelfde zijn als gevraagd: anders hernoemt
  // de route naar iets anders dan het control center denkt.
  if (a !== `${projectmap}/${submap}/${van}` || b !== `${projectmap}/${submap}/${naar}`) return null;
  return { van: a, naar: b };
}

/**
 * Uitvoermappen die het control center mag leegmaken: alleen die van de
 * fotografie, en alleen om een shoot opnieuw door Imagen te halen, of om de
 * oplevering van Broersma EDIT opnieuw samen te stellen (OUT/Oplevering). Anders
 * blijven de eindfoto's van de vorige bewerking naast de nieuwe staan, en dan
 * krijgt de klant beide in zijn deellink.
 *
 * Apart van AANLEVER_SUBMAPPEN en met een eigen `soort` in de route: wie een
 * aanlevermap leeg wil, kan zo nooit per ongeluk een oplevering wissen, en
 * andersom. Verwijderd is bij Dropbox niet weg — het staat in "Verwijderde
 * bestanden".
 */
export const LEEGMAAK_UITVOER = ["OUT/Photo's", "OUT/_controle/Photo's", "OUT/Oplevering"] as const;

export function isLeegmaakUitvoer(submap: string): boolean {
  return LEEGMAAK_UITVOER.some((m) => m.toLowerCase() === submap.toLowerCase());
}

/**
 * Waar één losse foto uit verwijderd mag worden: de fotomappen onder OUT, en
 * niets anders.
 *
 * Waarvoor: op de fotografie-projectpagina van het control center kan iemand
 * een eindfoto weghalen (een dubbele, een mislukte, een die de klant niet wil).
 * Die foto staat dan op een paar plekken: de eindfoto in OUT/Photo's, Imagens
 * bewaarde versie en de varianten onder OUT/_controle, en de opgeleverde kopie
 * in OUT/Oplevering. Alleen die mappen; video, 360, omgevingsfoto's en de
 * originelen in In/Raw blijven altijd buiten bereik.
 */
export const FOTO_VERWIJDER_SUBMAPPEN = MEDIA_SUBMAPPEN.filter(
  (m) => !/360|video|omgevingsfoto/i.test(m)
);

export function isFotoVerwijderSubmap(submap: string): boolean {
  return FOTO_VERWIJDER_SUBMAPPEN.some((m) => m.toLowerCase() === submap.toLowerCase());
}

/** Het volledige pad van één te verwijderen foto, of null als iets niet deugt. */
export function fotoVerwijderPad(projectmap: string, submap: string, bestandsnaam: string): string | null {
  if (!isMediaProjectmap(projectmap) || !isFotoVerwijderSubmap(submap)) return null;
  const naam = sanitizePathSegment(bestandsnaam);
  // Opschonen mag de naam niet veranderen: dan wees hij naar iets anders dan gevraagd.
  if (naam !== bestandsnaam || naam.length < 5 || naam.length > 180 || !BEELD.test(naam)) return null;
  return `${projectmap.replace(/\/+$/, "")}/${submap}/${naam}`;
}
