import { describe, expect, it } from "vitest";
import { aftelTekst, isBegonnen, rijStand, routeUrl, volgendeAfspraak } from "@/lib/vandaag";

const NU = new Date("2026-12-15T12:31:18+01:00").getTime();

describe("volgendeAfspraak", () => {
  const afspraken = [
    { id: "a", start: "2026-12-15T08:30:00+01:00" },
    { id: "b", start: "2026-12-15T15:00:00+01:00" },
    { id: "c", start: "2026-12-15T13:30:00+01:00" },
    { id: "dag", start: "2026-12-15" },
    { id: "leeg", start: null },
  ];

  it("kiest de vroegste afspraak die nog moet beginnen", () => {
    expect(volgendeAfspraak(afspraken, NU)?.id).toBe("c");
  });

  it("geeft null als alles geweest is", () => {
    expect(volgendeAfspraak(afspraken, new Date("2026-12-15T18:00:00+01:00").getTime())).toBeNull();
  });

  it("slaat dag-afspraken over", () => {
    expect(volgendeAfspraak([{ start: "2026-12-16" }], NU)).toBeNull();
  });
});

describe("aftelTekst", () => {
  it("toont minuten en seconden onder het uur", () => {
    expect(aftelTekst("2026-12-15T13:30:00+01:00", NU)).toBe("58:42");
  });

  it("toont uren erbij vanaf een uur", () => {
    expect(aftelTekst("2026-12-15T15:00:00+01:00", NU)).toBe("2:28:42");
  });

  it("blijft op nul staan na het tijdstip", () => {
    expect(aftelTekst("2026-12-15T08:30:00+01:00", NU)).toBe("00:00");
  });

  it("is leeg zonder tijdstip", () => {
    expect(aftelTekst("2026-12-15", NU)).toBe("");
    expect(aftelTekst(null, NU)).toBe("");
  });
});

describe("isBegonnen", () => {
  it("volgt het tijdstip", () => {
    expect(isBegonnen("2026-12-15T08:30:00+01:00", NU)).toBe(true);
    expect(isBegonnen("2026-12-15T13:30:00+01:00", NU)).toBe(false);
  });

  it("telt een dag-afspraak als begonnen", () => {
    expect(isBegonnen("2026-12-15", NU)).toBe(true);
  });
});

describe("routeUrl", () => {
  it("codeert het adres", () => {
    expect(routeUrl(" Bloemgracht 77, Amsterdam ")).toBe(
      "https://www.google.com/maps/dir/?api=1&destination=Bloemgracht%2077%2C%20Amsterdam"
    );
  });
});

describe("rijStand", () => {
  it("is geüpload als elk onderdeel klaar is, ook bij de volgende afspraak", () => {
    expect(rijStand({ onderdelen: [true, true], begonnen: false, isVolgende: true })).toBe("geupload");
  });

  it("vraagt om uploaden als een begonnen afspraak nog iets mist", () => {
    expect(rijStand({ onderdelen: [true, false], begonnen: true, isVolgende: false })).toBe("uploaden");
  });

  it("markeert de volgende afspraak", () => {
    expect(rijStand({ onderdelen: [false], begonnen: false, isVolgende: true })).toBe("volgende");
    expect(rijStand({ onderdelen: [], begonnen: false, isVolgende: true })).toBe("volgende");
  });

  it("toont niets te doen bij een latere afspraak", () => {
    expect(rijStand({ onderdelen: [false], begonnen: false, isVolgende: false })).toBe("straks");
  });

  it("toont niets als er geen dienst te volgen is", () => {
    expect(rijStand({ onderdelen: [], begonnen: true, isVolgende: false })).toBeNull();
  });
});
