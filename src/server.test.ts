import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BffConfig } from "./config.js";
import { makeApp } from "./server.js";
import { LIMITS, RateLimiter } from "./rate-limit.js";
import type { Upstream } from "./upstream.js";
import { UpstreamError } from "./upstream.js";
import type { Geocoder } from "./geocoder.js";

const CONFIG: BffConfig = {
  port: 0,
  upstreamUrl: "http://up.test",
  upstreamApiKey: "k",
  webDist: "./web/dist",
  nominatimUrl: "http://nominatim.test",
  nominatimUserAgent: "test-agent",
};

/** Colonia fixtures: activity spread so percentiles are meaningful. */
const OPP_ROWS = [
  { colonia: "CENTRO", target_count: 9, total_estab: 900, score: 100 },
  { colonia: "AMERICANA", target_count: 3, total_estab: 700, score: 233.33 },
  { colonia: "PROVIDENCIA", target_count: 1, total_estab: 500, score: 500 },
  { colonia: "SIN FARMACIAS", target_count: 0, total_estab: 300, score: null },
  { colonia: "CHIQUITA", target_count: 0, total_estab: 5, score: null }, // below MIN_ACTIVIDAD
  { colonia: null, target_count: 2, total_estab: 100, score: 50 },
];

function makeUpstreamMock(): Upstream {
  return {
    entidades: vi.fn(async () => ({
      entidades: [
        { clave: "09", nombre: "Ciudad de México" },
        { clave: "14", nombre: "Jalisco" },
      ],
    })),
    municipios: vi.fn(async () => ({
      entidad: "14",
      municipios: [
        {
          cve_mun: "14039",
          municipio: "Guadalajara",
          poblacion: 1385629,
          establecimientos: 100000,
          pobreza_pct: 20.5,
          irs_grado: "Muy bajo",
        },
        {
          cve_mun: "14120",
          municipio: "Zapopan",
          poblacion: 1476491,
          establecimientos: 90000,
          pobreza_pct: 18.2,
          irs_grado: "Muy bajo",
        },
      ],
    })),
    colonias: vi.fn(async () => ({
      cve_mun: "14039",
      colonias: [
        { colonia: "AMERICANA", num_establecimientos: 700 },
        { colonia: "CENTRO", num_establecimientos: 900 },
        { colonia: "CHIQUITA", num_establecimientos: 5 },
      ],
    })),
    opportunityByColonia: vi.fn(async () => ({
      cve_mun: "14039",
      colonias: OPP_ROWS,
    })),
    // AGEB explore path: two labeled AGEBs sharing one colonia (dedupe case)
    // plus one below the population floor and one that fails to label.
    opportunityByAgeb: vi.fn(async () => ({
      cve_mun: "14039",
      agebs: [
        {
          cvegeo: "1403900010101",
          ambito: "Urbana",
          pobtot: 8000,
          target_count: 1,
          total_estab: 400,
          score: 8000,
          rezago_grado: "Muy bajo",
        },
        {
          cvegeo: "1403900010102",
          ambito: "Urbana",
          pobtot: 6000,
          target_count: 0,
          total_estab: 300,
          score: null,
          rezago_grado: "Bajo",
        },
        {
          cvegeo: "1403900010103",
          ambito: "Urbana",
          pobtot: 5000,
          target_count: 4,
          total_estab: 350,
          score: 1250,
          rezago_grado: "Medio",
        },
        {
          cvegeo: "1403900010105",
          ambito: "Urbana",
          pobtot: 4500,
          target_count: 2,
          total_estab: 280,
          score: 2250,
          rezago_grado: "Alto",
        },
        {
          cvegeo: "1403900010106",
          ambito: "Urbana",
          pobtot: 4200,
          target_count: 1,
          total_estab: 260,
          score: 4200,
          rezago_grado: "Medio",
        },
        {
          cvegeo: "1403900010104",
          ambito: "Urbana",
          pobtot: 100,
          target_count: 0,
          total_estab: 10,
          score: null,
          rezago_grado: null,
        },
      ],
    })),
    coloniasByAgeb: vi.fn(async (cvegeo: string) => {
      // 0101+0102 share AMERICANA (dedupe case); 0103 is unlabeled and must
      // be skipped — never shown as a raw cvegeo.
      const labels: Record<string, string | null> = {
        "1403900010101": "AMERICANA",
        "1403900010102": "AMERICANA",
        "1403900010103": null,
        "1403900010105": "OBLATOS",
        "1403900010106": "SANTA TERE",
      };
      const label = labels[cvegeo] ?? null;
      return {
        cvegeo,
        colonias: label ? [{ colonia: label, num_establecimientos: 200 }] : [],
      };
    }),
    resolveAgeb: vi.fn(async () => ({
      lat: 20.6656,
      lon: -103.4058,
      cvegeo: "1403900010101",
      ambito: "Urbana",
      cve_mun: "14039",
    })),
    riskSummary: vi.fn(async () => ({
      entidad: "14",
      municipios: [
        { cve_mun: "14039", delitos_per_1k_pop: 30 },
        { cve_mun: "14120", delitos_per_1k_pop: 20 },
        { cve_mun: "14098", delitos_per_1k_pop: 40 },
      ],
    })),
  } as unknown as Upstream;
}

function makeGeocoderMock(): Geocoder {
  return {
    search: vi.fn(async () => ({
      lat: 20.6656,
      lon: -103.4058,
      displayName:
        "Av. de las Rosas 500, Chapalita, Guadalajara, Jalisco, México",
    })),
  } as unknown as Geocoder;
}

function makeTestApp(
  upstream = makeUpstreamMock(),
  geocoder = makeGeocoderMock(),
) {
  // Generous limiters so route tests never trip 429 accidentally.
  const limiters = {
    general: new RateLimiter({ windowMs: 60_000, max: 10_000 }),
    verdict: new RateLimiter({ windowMs: 60_000, max: 10_000 }),
    explore: new RateLimiter({ windowMs: 60_000, max: 10_000 }),
  };
  return {
    app: makeApp({ config: CONFIG, upstream, geocoder, limiters }),
    upstream,
    geocoder,
  };
}

describe("GET /api/estados", () => {
  it("returns all 32-list entidades, every one active (national coverage)", async () => {
    const { app } = makeTestApp();
    const res = await app.request("/api/estados");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(
      body.estados.every((e: { activo: boolean }) => e.activo === true),
    ).toBe(true);
  });
});

describe("GET /api/municipios", () => {
  it("validates estado", async () => {
    const { app } = makeTestApp();
    expect((await app.request("/api/municipios?estado=99")).status).toBe(400);
    expect((await app.request("/api/municipios")).status).toBe(400);
  });

  it("serves ANY valid estado from upstream — no próximamente gate", async () => {
    const { app, upstream } = makeTestApp();
    const body = await (await app.request("/api/municipios?estado=09")).json();
    expect(body.proximamente).toBeUndefined();
    expect(upstream.municipios).toHaveBeenCalledWith("09");
    expect(body.municipios.length).toBeGreaterThan(0);
  });

  it("drops nameless warehouse-noise rows (e.g. cve 19999)", async () => {
    const upstream = makeUpstreamMock();
    (upstream.municipios as ReturnType<typeof vi.fn>).mockResolvedValue({
      entidad: "19",
      municipios: [
        {
          cve_mun: "19039",
          municipio: "Monterrey",
          poblacion: 1,
          establecimientos: 1,
          pobreza_pct: null,
          irs_grado: null,
        },
        {
          cve_mun: "19999",
          municipio: null,
          poblacion: null,
          establecimientos: 1,
          pobreza_pct: null,
          irs_grado: null,
        },
      ],
    });
    const { app } = makeTestApp(upstream);
    const body = await (await app.request("/api/municipios?estado=19")).json();
    expect(body.municipios).toHaveLength(1);
    expect(body.municipios[0].nombre).toBe("Monterrey");
  });

  it("cooks municipios sorted, all active", async () => {
    const { app } = makeTestApp();
    const body = await (await app.request("/api/municipios?estado=14")).json();
    expect(body.municipios.map((m: { nombre: string }) => m.nombre)).toEqual([
      "Guadalajara",
      "Zapopan",
    ]);
    expect(
      body.municipios.every((m: { activo: boolean }) => m.activo === true),
    ).toBe(true);
  });
});

describe("GET /api/colonias", () => {
  it("validates municipio shape", async () => {
    const { app } = makeTestApp();
    expect((await app.request("/api/colonias?municipio=abc")).status).toBe(400);
  });

  it("serves any municipio, alphabetized, dropping low-activity noise", async () => {
    const { app, upstream } = makeTestApp();
    const body = await (
      await app.request("/api/colonias?municipio=14120")
    ).json();
    expect(upstream.colonias).toHaveBeenCalledWith("14120");
    expect(body.colonias).toEqual(["AMERICANA", "CENTRO"]); // CHIQUITA filtered
  });
});

describe("GET /api/verdict", () => {
  it("validates giro, municipio, colonia", async () => {
    const { app } = makeTestApp();
    expect(
      (await app.request("/api/verdict?giro=nope&municipio=14039&colonia=X"))
        .status,
    ).toBe(400);
    expect(
      (await app.request("/api/verdict?giro=farmacia&municipio=1&colonia=X"))
        .status,
    ).toBe(400);
    expect(
      (await app.request("/api/verdict?giro=farmacia&municipio=14039&colonia="))
        .status,
    ).toBe(400);
  });

  it("returns a cooked verdict with all four factors and no raw rows", async () => {
    const { app } = makeTestApp();
    const res = await app.request(
      "/api/verdict?giro=farmacia&municipio=14039&colonia=americana",
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.lugar).toEqual({
      municipio: "14039",
      municipioNombre: "Guadalajara",
      colonia: "AMERICANA",
      grano: "zona", // AMERICANA is an Explore-labeled zone → same-source verdict
    });
    expect(body.veredicto.palabra).toMatch(/Va|Aguas|Mejor no/);
    for (const f of ["competencia", "gente", "poder", "riesgo"] as const) {
      expect(body.veredicto[f].nivel).toBeGreaterThanOrEqual(0);
      expect(body.veredicto[f].frase).toBeTruthy();
    }
    // raw establishment rows must never cross the wire
    expect(JSON.stringify(body)).not.toContain("total_estab");
    expect(JSON.stringify(body)).not.toContain("target_scian");
  });

  it("404s honestly for a colonia without enough activity", async () => {
    const { app } = makeTestApp();
    const res = await app.request(
      "/api/verdict?giro=farmacia&municipio=14039&colonia=CHIQUITA",
    );
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toMatch(/suficiente actividad/);
  });

  it("survives a risk-summary outage with neutral riesgo", async () => {
    const upstream = makeUpstreamMock();
    (upstream.riskSummary as ReturnType<typeof vi.fn>).mockRejectedValue(
      new UpstreamError("boom", 502),
    );
    const { app } = makeTestApp(upstream);
    const res = await app.request(
      "/api/verdict?giro=farmacia&municipio=14039&colonia=AMERICANA",
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.veredicto.riesgo.frase).toMatch(/tómalo con reserva/);
  });

  it("502s cooked when the core opportunity call fails", async () => {
    const upstream = makeUpstreamMock();
    (
      upstream.opportunityByColonia as ReturnType<typeof vi.fn>
    ).mockRejectedValue(new UpstreamError("down", 500));
    const { app } = makeTestApp(upstream);
    // CENTRO is not an AGEB label → colonia-grain path → upstream failure
    const res = await app.request(
      "/api/verdict?giro=farmacia&municipio=14039&colonia=CENTRO",
    );
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error).toMatch(/no están disponibles/);
  });

  it("matches the Explore zone score exactly for an Explore-listed label", async () => {
    // The 2026-07-19 contradiction: Explore ranked a zone verde 76, Validate
    // flipped it to roja 40 — every factor came from a different source.
    // Same-source rule: both must score from the same AGEB aggregate.
    const { app } = makeTestApp();
    const exploreBody = await (
      await app.request("/api/explore?giro=farmacia&municipio=14039")
    ).json();
    const zona = exploreBody.zonas.find(
      (z: { colonia: string }) => z.colonia === "AMERICANA",
    );
    const verdictBody = await (
      await app.request(
        "/api/verdict?giro=farmacia&municipio=14039&colonia=AMERICANA",
      )
    ).json();
    expect(verdictBody.veredicto.score).toBe(zona.score);
    expect(verdictBody.veredicto.luz).toBe(zona.luz);
    expect(verdictBody.lugar.grano).toBe("zona");
    // zone-grain inputs surfaced honestly: competencia + poder labeled zona
    expect(verdictBody.veredicto.competencia.grain).toBe("zona");
    expect(verdictBody.veredicto.poder.grain).toBe("zona");
  });

  it("keeps the colonia-grain verdict (grano colonia) for non-Explore labels", async () => {
    const { app } = makeTestApp();
    const body = await (
      await app.request(
        "/api/verdict?giro=farmacia&municipio=14039&colonia=CENTRO",
      )
    ).json();
    expect(body.ok).toBe(true);
    expect(body.lugar.grano).toBe("colonia");
    expect(body.veredicto.competencia.grain).toBe("colonia");
  });

  it("degrades to the colonia-grain verdict when the AGEB path fails", async () => {
    const upstream = makeUpstreamMock();
    (upstream.opportunityByAgeb as ReturnType<typeof vi.fn>).mockRejectedValue(
      new UpstreamError("down", 500),
    );
    const { app } = makeTestApp(upstream);
    const res = await app.request(
      "/api/verdict?giro=farmacia&municipio=14039&colonia=AMERICANA",
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.lugar.grano).toBe("colonia");
  });
});

describe("GET /api/explore", () => {
  it("uses the AGEB path: colonia labels, habitantes, dedupe, no cvegeo leak", async () => {
    const { app } = makeTestApp();
    const res = await app.request("/api/explore?giro=farmacia&municipio=14039");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.municipioNombre).toBe("Guadalajara");
    const scores = body.zonas.map((z: { score: number }) => z.score);
    expect([...scores].sort((a: number, b: number) => b - a)).toEqual(scores);
    const names = body.zonas.map((z: { colonia: string }) => z.colonia);
    // two AGEBs share AMERICANA → ONE zone with AGGREGATED competitors and
    // population (not the rosiest single AGEB — audit W2)
    expect(names.filter((n: string) => n === "AMERICANA")).toHaveLength(1);
    const americana = body.zonas.find(
      (z: { colonia: string }) => z.colonia === "AMERICANA",
    );
    expect(americana.comp).toBe(1); // 1 + 0 across its two AGEBs
    expect(americana.habitantes).toBe(14000); // 8000 + 6000
    expect(names).toEqual(
      expect.arrayContaining(["AMERICANA", "OBLATOS", "SANTA TERE"]),
    );
    // real population crosses the wire rounded, raw AGEB keys never do
    expect(body.zonas[0].habitantes % 100).toBe(0);
    expect(JSON.stringify(body)).not.toContain("cvegeo");
    expect(JSON.stringify(body)).not.toContain("14039000101");
  });

  it("falls back to colonia grain when AGEB zones are too few", async () => {
    const upstream = makeUpstreamMock();
    (upstream.opportunityByAgeb as ReturnType<typeof vi.fn>).mockResolvedValue({
      cve_mun: "14039",
      agebs: [],
    });
    const { app } = makeTestApp(upstream);
    const body = await (
      await app.request("/api/explore?giro=farmacia&municipio=14039")
    ).json();
    const names = body.zonas.map((z: { colonia: string }) => z.colonia);
    expect(names).toContain("CENTRO"); // colonia-grain dataset
    expect(names).not.toContain("CHIQUITA"); // noise floor still applies
    const green = body.zonas.find((z: { comp: number }) => z.comp === 0);
    expect(green.luz).not.toBe("verde");
  });

  it("serves any valid municipio — no metro gate", async () => {
    const { app } = makeTestApp();
    expect(
      (await app.request("/api/explore?giro=cafe&municipio=14120")).status,
    ).toBe(200);
  });
});

describe("rate limiting", () => {
  it("429s the explore bucket after its limit; verdict and general have their own budgets", async () => {
    const upstream = makeUpstreamMock();
    const limiters = {
      general: new RateLimiter(LIMITS.general),
      verdict: new RateLimiter(LIMITS.verdict),
      explore: new RateLimiter({ windowMs: 60_000, max: 2 }),
    };
    const app = makeApp({ config: CONFIG, upstream, limiters });
    const q = "/api/explore?giro=farmacia&municipio=14039";
    expect((await app.request(q)).status).toBe(200);
    expect((await app.request(q)).status).toBe(200);
    expect((await app.request(q)).status).toBe(429);
    // explore exhaustion must not consume verdict or general budgets
    expect(
      (
        await app.request(
          "/api/verdict?giro=farmacia&municipio=14039&colonia=AMERICANA",
        )
      ).status,
    ).toBe(200);
    expect((await app.request("/api/giros")).status).toBe(200);
  });

  it("buckets by X-Forwarded-For client", async () => {
    const upstream = makeUpstreamMock();
    const limiters = {
      general: new RateLimiter(LIMITS.general),
      verdict: new RateLimiter(LIMITS.verdict),
      explore: new RateLimiter({ windowMs: 60_000, max: 1 }),
    };
    const app = makeApp({ config: CONFIG, upstream, limiters });
    const q = "/api/explore?giro=farmacia&municipio=14039";
    const asIp = (ip: string) =>
      app.request(q, { headers: { "x-forwarded-for": ip } });
    expect((await asIp("1.1.1.1")).status).toBe(200);
    expect((await asIp("1.1.1.1")).status).toBe(429);
    expect((await asIp("2.2.2.2")).status).toBe(200);
  });
});

describe("GET /api/giros", () => {
  it("exposes UI fields only — no SCIAN codes or engine tuning", async () => {
    const { app } = makeTestApp();
    const body = await (await app.request("/api/giros")).json();
    expect(body.giros).toHaveLength(6);
    const farmacia = body.giros.find(
      (g: { id: string }) => g.id === "farmacia",
    );
    expect(farmacia).toEqual({
      id: "farmacia",
      label: "Farmacia",
      emoji: "💊",
      precio: 349,
    });
    expect(JSON.stringify(body)).not.toContain("464111");
    expect(JSON.stringify(body)).not.toContain("tolerancia");
  });
});

describe("GET /api/verdict-direccion", () => {
  it("resolves address → AGEB → zone-grain verdict with zone rezago", async () => {
    const { app, upstream, geocoder } = makeTestApp();
    const res = await app.request(
      "/api/verdict-direccion?giro=farmacia&direccion=Av.%20de%20las%20Rosas%20500&municipio=14039",
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    // resolved AGEB 0101: comp=1, rezago Muy bajo → poder zone-grain
    expect(body.lugar.grano).toBe("zona");
    expect(body.lugar.colonia).toBe("AMERICANA");
    expect(body.lugar.direccion).toMatch(/Av\. de las Rosas/);
    expect(body.veredicto.competencia.grain).toBe("zona");
    expect(body.veredicto.poder.grain).toBe("zona");
    expect(body.veredicto.poder.nivel).toBe(85); // Muy bajo rezago
    // scoping: geocode query carries the muni name, resolve got real coords
    expect(
      (geocoder.search as ReturnType<typeof vi.fn>).mock.calls[0]![0],
    ).toContain("Guadalajara");
    expect(upstream.resolveAgeb).toHaveBeenCalledWith(20.6656, -103.4058);
    // no raw keys leak
    expect(JSON.stringify(body)).not.toContain("cvegeo");
  });

  it("falls back to colonia grain when the AGEB is outside the top-100 set", async () => {
    const upstream = makeUpstreamMock();
    (upstream.resolveAgeb as ReturnType<typeof vi.fn>).mockResolvedValue({
      lat: 20.6,
      lon: -103.4,
      cvegeo: "1403900019999", // not in opportunityByAgeb mock rows
      ambito: "Urbana",
      cve_mun: "14039",
    });
    (upstream.coloniasByAgeb as ReturnType<typeof vi.fn>).mockResolvedValue({
      cvegeo: "1403900019999",
      colonias: [{ colonia: "CENTRO", num_establecimientos: 300 }],
    });
    const { app } = makeTestApp(upstream);
    const body = await (
      await app.request(
        "/api/verdict-direccion?giro=farmacia&direccion=Calle%20Falsa%20123",
      )
    ).json();
    expect(body.ok).toBe(true);
    expect(body.lugar.grano).toBe("colonia");
    expect(body.lugar.colonia).toBe("CENTRO");
    expect(body.veredicto.competencia.grain).toBe("colonia");
  });

  it("404s honestly when the address does not geocode", async () => {
    const geocoder = {
      search: vi.fn(async () => null),
    } as unknown as Geocoder;
    const { app } = makeTestApp(makeUpstreamMock(), geocoder);
    const res = await app.request(
      "/api/verdict-direccion?giro=farmacia&direccion=xxxxx%20yyyyy",
    );
    expect(res.status).toBe(404);
    expect((await res.json()).error).toMatch(/No encontramos esa dirección/);
  });

  it("502s when the geocoder is down (distinct from no-match)", async () => {
    const geocoder = {
      search: vi.fn(async () => {
        throw new Error("timeout");
      }),
    } as unknown as Geocoder;
    const { app } = makeTestApp(makeUpstreamMock(), geocoder);
    const res = await app.request(
      "/api/verdict-direccion?giro=farmacia&direccion=Av.%20Chapultepec%20480",
    );
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/no está disponible/);
  });

  it("404s honestly when the point falls outside every AGEB", async () => {
    const upstream = makeUpstreamMock();
    (upstream.resolveAgeb as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    const { app } = makeTestApp(upstream);
    const res = await app.request(
      "/api/verdict-direccion?giro=farmacia&direccion=Rancho%20Perdido%20s/n",
    );
    expect(res.status).toBe(404);
    expect((await res.json()).error).toMatch(/zonas censadas/);
  });

  it("validates giro and direccion length", async () => {
    const { app } = makeTestApp();
    expect(
      (
        await app.request(
          "/api/verdict-direccion?giro=nope&direccion=Calle%201234",
        )
      ).status,
    ).toBe(400);
    expect(
      (await app.request("/api/verdict-direccion?giro=farmacia&direccion=ab"))
        .status,
    ).toBe(400);
  });
});

describe("giro names that exist on Object.prototype", () => {
  it.each([
    "__proto__",
    "constructor",
    "prototype",
    "toString",
    "hasOwnProperty",
    "0",
  ])("%s is an unknown giro on every route, with no outside call", async (g) => {
    const { app, upstream, geocoder } = makeTestApp();
    for (const path of [
      `/api/verdict?giro=${g}&municipio=14039&colonia=AMERICANA`,
      `/api/explore?giro=${g}&municipio=14039`,
      `/api/verdict-direccion?giro=${g}&direccion=Calle%201234`,
    ]) {
      const res = await app.request(path);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: "giro inválido" });
    }
    expect(upstream.municipios).not.toHaveBeenCalled();
    expect(geocoder.search).not.toHaveBeenCalled();
  });
});

describe("small-town relief floor", () => {
  it("keeps sub-25 colonias when a rural muni has nothing above the floor", async () => {
    const upstream = makeUpstreamMock();
    (upstream.colonias as ReturnType<typeof vi.fn>).mockResolvedValue({
      cve_mun: "08008",
      colonias: [
        { colonia: "CENTRO", num_establecimientos: 12 },
        { colonia: "LA MESA", num_establecimientos: 6 },
        { colonia: "SOLITARIA", num_establecimientos: 2 }, // below hard minimum
      ],
    });
    const { app } = makeTestApp(upstream);
    const body = await (
      await app.request("/api/colonias?municipio=08008")
    ).json();
    expect(body.colonias).toEqual(["CENTRO", "LA MESA"]);
  });
});

describe("unknown /api paths", () => {
  it("returns JSON 404, never the SPA fallback", async () => {
    const { app } = makeTestApp();
    const res = await app.request("/api/nope");
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.ok).toBe(false);
  });
});

describe("GET /api/health", () => {
  it("responds ok", async () => {
    const { app } = makeTestApp();
    const body = await (await app.request("/api/health")).json();
    expect(body.ok).toBe(true);
  });
});

beforeEach(() => {
  vi.restoreAllMocks();
});
