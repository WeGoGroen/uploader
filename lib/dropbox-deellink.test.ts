import { afterEach, describe, expect, it, vi } from "vitest";
import { getOrCreateSharedLink, isOpenbareLink } from "./dropbox";

const openbaar = (url: string) => ({
  url,
  link_permissions: { effective_audience: { ".tag": "public" }, resolved_visibility: { ".tag": "public" } },
});
const alleenTeam = (url: string) => ({
  url,
  link_permissions: { effective_audience: { ".tag": "team" }, resolved_visibility: { ".tag": "team_only" } },
});

function antwoord(status: number, body: unknown): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
}

/** Zet de antwoorden van Dropbox klaar, in volgorde, en houdt bij wat er gevraagd is. */
function dropbox(...antwoorden: Response[]) {
  const vragen: { route: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      vragen.push({ route: url.split("/2/")[1], body: JSON.parse(String(init.body)) });
      const volgende = antwoorden.shift();
      if (!volgende) throw new Error(`onverwachte aanroep: ${url}`);
      return volgende;
    })
  );
  return vragen;
}

afterEach(() => vi.unstubAllGlobals());

describe("isOpenbareLink", () => {
  it("openbaar is openbaar", () => {
    expect(isOpenbareLink(openbaar("u"))).toBe(true);
  });

  it("alleen team, een wachtwoord of geen gegevens is het niet", () => {
    expect(isOpenbareLink(alleenTeam("u"))).toBe(false);
    expect(isOpenbareLink({ url: "u", link_permissions: { effective_audience: { ".tag": "password" } } })).toBe(false);
    expect(
      isOpenbareLink({ url: "u", link_permissions: { effective_audience: { ".tag": "public" }, require_password: true } })
    ).toBe(false);
    expect(isOpenbareLink({ url: "u" })).toBe(false);
  });

  it("valt terug op resolved_visibility als effective_audience ontbreekt", () => {
    expect(isOpenbareLink({ url: "u", link_permissions: { resolved_visibility: { ".tag": "public" } } })).toBe(true);
  });
});

describe("getOrCreateSharedLink", () => {
  it("vraagt bij een nieuwe link uitdrukkelijk om openbaar", async () => {
    const vragen = dropbox(antwoord(200, openbaar("https://dbx/nieuw")));
    expect(await getOrCreateSharedLink("t", "/map")).toBe("https://dbx/nieuw");
    expect(vragen).toEqual([
      {
        route: "sharing/create_shared_link_with_settings",
        body: { path: "/map", settings: { audience: "public", access: "viewer" } },
      },
    ]);
  });

  it("geeft een bestaande openbare link ongemoeid terug", async () => {
    const vragen = dropbox(
      antwoord(409, '{"error_summary":"shared_link_already_exists/.."}'),
      antwoord(200, { links: [openbaar("https://dbx/bestaand")] })
    );
    expect(await getOrCreateSharedLink("t", "/map")).toBe("https://dbx/bestaand");
    expect(vragen.map((v) => v.route)).toEqual([
      "sharing/create_shared_link_with_settings",
      "sharing/list_shared_links",
    ]);
  });

  it("maakt een bestaande link die alleen voor het team is alsnog openbaar", async () => {
    const vragen = dropbox(
      antwoord(409, '{"error_summary":"shared_link_already_exists/.."}'),
      antwoord(200, { links: [alleenTeam("https://dbx/team")] }),
      antwoord(200, openbaar("https://dbx/team"))
    );
    expect(await getOrCreateSharedLink("t", "/map")).toBe("https://dbx/team");
    expect(vragen[2]).toEqual({
      route: "sharing/modify_shared_link_settings",
      body: { url: "https://dbx/team", settings: { audience: "public", require_password: false } },
    });
  });

  it("kiest de openbare als er ook een teamlink op de map staat", async () => {
    dropbox(
      antwoord(409, '{"error_summary":"shared_link_already_exists/.."}'),
      antwoord(200, { links: [alleenTeam("https://dbx/team"), openbaar("https://dbx/open")] })
    );
    expect(await getOrCreateSharedLink("t", "/map")).toBe("https://dbx/open");
  });

  it("geeft geen link terug als Dropbox hem niet openbaar wil maken", async () => {
    dropbox(
      antwoord(409, '{"error_summary":"shared_link_already_exists/.."}'),
      antwoord(200, { links: [alleenTeam("https://dbx/team")] }),
      antwoord(409, '{"error_summary":"settings_error/invalid_settings/.."}')
    );
    await expect(getOrCreateSharedLink("t", "/map")).rejects.toThrow(/niet openbaar/);
  });

  it("ook niet als het teambeleid de nieuwe link stil terugzet naar alleen team", async () => {
    dropbox(antwoord(200, alleenTeam("https://dbx/nieuw")), antwoord(200, alleenTeam("https://dbx/nieuw")));
    await expect(getOrCreateSharedLink("t", "/map")).rejects.toThrow(/niet openbaar/);
  });
});
