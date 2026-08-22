import React, { useState, useRef, useCallback } from "react";
import {
  Leaf, Camera, Search, Home as HomeIcon, CheckCircle2, AlertTriangle,
  XCircle, Info, ChevronDown, ChevronRight, Clock, ExternalLink,
  UserCheck, Upload, RefreshCw, ArrowLeft, HelpCircle, BookOpen,
  Sprout, ImageOff, ScanLine
} from "lucide-react";

/* ------------------------------------------------------------------ */
/*  DESIGN TOKENS                                                      */
/* ------------------------------------------------------------------ */
const T = {
  ink: "#182A1E",
  paper: "#F1ECDD",
  paperDeep: "#E7E0CB",
  forest: "#16321F",
  forestDeep: "#0E2216",
  moss: "#4B6C4F",
  brass: "#A9823F",
  verified: "#2E6B45",
  verifiedBg: "#E4EEE2",
  partial: "#A9823F",
  partialBg: "#F3E8D3",
  unverified: "#9C4430",
  unverifiedBg: "#F3E0D8",
  hair: "#C9BE9F",
};

const FONT_IMPORT = `@import url('https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500;9..144,600;9..144,700&family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap');`;

/* ------------------------------------------------------------------ */
/*  ANTHROPIC API HELPERS                                              */
/* ------------------------------------------------------------------ */
async function callClaude(messages, { maxTokens = 1000 } = {}) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: maxTokens,
      messages,
    }),
  });
  const data = await res.json();
  const text = (data.content || [])
    .map((b) => (b.type === "text" ? b.text : ""))
    .filter(Boolean)
    .join("\n");
  return text;
}

function parseJSONLoose(text) {
  const cleaned = text.replace(/```json/gi, "").replace(/```/g, "").trim();
  const start = cleaned.indexOf("{");
  const startArr = cleaned.indexOf("[");
  let s = start;
  if (startArr !== -1 && (start === -1 || startArr < start)) s = startArr;
  const sliced = s >= 0 ? cleaned.slice(s) : cleaned;
  try {
    return JSON.parse(sliced);
  } catch (e) {
    try {
      return JSON.parse(cleaned);
    } catch (e2) {
      return null;
    }
  }
}

function fileToResizedBase64(file, maxDim = 1024) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const reader = new FileReader();
    reader.onload = () => {
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          if (width > height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
        resolve({
          base64: dataUrl.split(",")[1],
          mediaType: "image/jpeg",
          preview: dataUrl,
          width,
          height,
        });
      };
      img.onerror = () => reject(new Error("Could not read image"));
      img.src = reader.result;
    };
    reader.onerror = () => reject(new Error("Could not read file"));
    reader.readAsDataURL(file);
  });
}

/* ------------------------------------------------------------------ */
/*  EXTERNAL BOTANICAL SOURCES (real public APIs, no key required)     */
/* ------------------------------------------------------------------ */

// GBIF Backbone Taxonomy — real, public, no key.
async function verifyWithGBIF(scientificName) {
  const url = `https://api.gbif.org/v1/species/match?name=${encodeURIComponent(
    scientificName
  )}&kingdom=Plantae`;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error("GBIF request failed: " + res.status);
    const data = await res.json();
    return { ok: true, url, data, retrievedAt: new Date().toISOString() };
  } catch (e) {
    return { ok: false, url, error: e.message, retrievedAt: new Date().toISOString() };
  }
}

// Kew POWO — real, public API. May fail due to CORS in-browser; handled honestly.
async function verifyWithPOWO(scientificName) {
  const url = `https://powo.science.kew.org/api/2/search?q=${encodeURIComponent(
    scientificName
  )}&f=accepted_names`;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error("POWO request failed: " + res.status);
    const data = await res.json();
    return { ok: true, url, data, retrievedAt: new Date().toISOString() };
  } catch (e) {
    return { ok: false, url, error: e.message, retrievedAt: new Date().toISOString() };
  }
}

// iNaturalist taxa — real, public API. Supporting identification evidence only.
async function supportFromINaturalist(scientificName) {
  const url = `https://api.inaturalist.org/v1/taxa?q=${encodeURIComponent(
    scientificName
  )}&rank=species,genus&per_page=3`;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error("iNaturalist request failed: " + res.status);
    const data = await res.json();
    return { ok: true, url, data, retrievedAt: new Date().toISOString() };
  } catch (e) {
    return { ok: false, url, error: e.message, retrievedAt: new Date().toISOString() };
  }
}

/* ------------------------------------------------------------------ */
/*  VERIFICATION LOGIC — AI never grades itself                        */
/* ------------------------------------------------------------------ */
const STATUS = {
  VERIFIED: "VERIFIED",
  PARTIALLY_VERIFIED: "PARTIALLY_VERIFIED",
  UNCONFIRMED: "UNCONFIRMED",
  NO_AUTHORITATIVE_RECORD: "NO_AUTHORITATIVE_RECORD",
  VERIFICATION_UNAVAILABLE: "VERIFICATION_UNAVAILABLE",
};

async function verifyCandidate(candidate) {
  const [gbif, powo, inat] = await Promise.all([
    verifyWithGBIF(candidate.scientificName),
    verifyWithPOWO(candidate.scientificName),
    supportFromINaturalist(candidate.scientificName),
  ]);

  const sources = [];
  let facts = null;
  let status = STATUS.VERIFICATION_UNAVAILABLE;

  const gbifMatched = gbif.ok && gbif.data && gbif.data.matchType && gbif.data.matchType !== "NONE";
  const powoMatched =
    powo.ok && powo.data && Array.isArray(powo.data.results) && powo.data.results.length > 0;

  if (gbif.ok) {
    sources.push({
      name: "GBIF Backbone Taxonomy",
      type: "AUTHORITATIVE_BOTANICAL_SOURCE",
      url: gbif.data && gbif.data.usageKey
        ? `https://www.gbif.org/species/${gbif.data.usageKey}`
        : gbif.url,
      retrievedAt: gbif.retrievedAt,
      matched: gbifMatched,
      raw: gbif.data,
    });
  } else {
    sources.push({
      name: "GBIF Backbone Taxonomy",
      type: "AUTHORITATIVE_BOTANICAL_SOURCE",
      url: gbif.url,
      retrievedAt: gbif.retrievedAt,
      matched: false,
      error: gbif.error,
    });
  }

  if (powo.ok) {
    sources.push({
      name: "Royal Botanic Gardens, Kew — Plants of the World Online (POWO)",
      type: "AUTHORITATIVE_BOTANICAL_SOURCE",
      url: `https://powo.science.kew.org/results?q=${encodeURIComponent(candidate.scientificName)}`,
      retrievedAt: powo.retrievedAt,
      matched: powoMatched,
      raw: powo.data,
    });
  } else {
    sources.push({
      name: "Royal Botanic Gardens, Kew — Plants of the World Online (POWO)",
      type: "AUTHORITATIVE_BOTANICAL_SOURCE",
      url: powo.url,
      retrievedAt: powo.retrievedAt,
      matched: false,
      error: powo.error,
    });
  }

  if (inat.ok) {
    sources.push({
      name: "iNaturalist",
      type: "SUPPORTING_IDENTIFICATION_SOURCE",
      url: `https://www.inaturalist.org/taxa/search?q=${encodeURIComponent(candidate.scientificName)}`,
      retrievedAt: inat.retrievedAt,
      matched: inat.ok && inat.data && Array.isArray(inat.data.results) && inat.data.results.length > 0,
      raw: inat.data,
    });
  }

  // Build verified facts strictly from authoritative sources, never from the AI.
  if (gbifMatched) {
    const d = gbif.data;
    facts = {
      acceptedName: d.canonicalName || d.scientificName || null,
      family: d.family || null,
      genus: d.genus || null,
      species: d.species || null,
      rank: d.rank || null,
      taxonomicStatus: d.status || null,
      source: "GBIF Backbone Taxonomy",
    };
  }
  if (powoMatched) {
    const r = powo.data.results[0];
    facts = {
      ...(facts || {}),
      acceptedName: (r.name && r.name.replace(/<[^>]+>/g, "")) || (facts && facts.acceptedName) || null,
      family: r.family || (facts && facts.family) || null,
      author: r.author || null,
      synonym: r.synonym === true,
      source: facts ? facts.source + " · POWO" : "POWO",
    };
  }

  const anyUnavailable = !gbif.ok && !powo.ok;
  if (anyUnavailable) {
    status = STATUS.VERIFICATION_UNAVAILABLE;
  } else if (gbifMatched && powoMatched) {
    status = STATUS.VERIFIED;
  } else if (gbifMatched || powoMatched) {
    status = STATUS.PARTIALLY_VERIFIED;
  } else if (gbif.ok && powo.ok) {
    status = STATUS.NO_AUTHORITATIVE_RECORD;
  } else {
    status = STATUS.UNCONFIRMED;
  }

  return { status, sources, facts };
}

/* ------------------------------------------------------------------ */
/*  SMALL UI PRIMITIVES                                                */
/* ------------------------------------------------------------------ */
function StatusStamp({ status, size = "md" }) {
  const map = {
    VERIFIED: { label: "Verified", color: T.verified, bg: T.verifiedBg, Icon: CheckCircle2 },
    PARTIALLY_VERIFIED: { label: "Partially verified", color: T.partial, bg: T.partialBg, Icon: AlertTriangle },
    UNCONFIRMED: { label: "Unconfirmed", color: T.unverified, bg: T.unverifiedBg, Icon: XCircle },
    IDENTIFICATION_UNCERTAIN: { label: "Uncertain", color: T.partial, bg: T.partialBg, Icon: AlertTriangle },
    NO_AUTHORITATIVE_RECORD: { label: "No authoritative record", color: T.unverified, bg: T.unverifiedBg, Icon: XCircle },
    CONFLICTING_SOURCES: { label: "Conflicting sources", color: T.partial, bg: T.partialBg, Icon: AlertTriangle },
    VERIFICATION_UNAVAILABLE: { label: "Verification unavailable", color: "#6b6152", bg: "#EAE4D2", Icon: RefreshCw },
  };
  const m = map[status] || map.VERIFICATION_UNAVAILABLE;
  const pad = size === "sm" ? "4px 10px" : "7px 14px";
  const fs = size === "sm" ? 11 : 13;
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: pad,
        borderRadius: 999,
        background: m.bg,
        color: m.color,
        fontFamily: "Inter, sans-serif",
        fontWeight: 700,
        fontSize: fs,
        letterSpacing: 0.2,
        border: `1px solid ${m.color}33`,
      }}
    >
      <m.Icon size={size === "sm" ? 12 : 14} strokeWidth={2.5} />
      {m.label}
    </span>
  );
}

function SectionLabel({ children }) {
  return (
    <div
      style={{
        fontFamily: "JetBrains Mono, monospace",
        fontSize: 10.5,
        letterSpacing: 1.6,
        textTransform: "uppercase",
        color: T.moss,
        marginBottom: 8,
        fontWeight: 600,
      }}
    >
      {children}
    </div>
  );
}

function SpecimenCard({ children, style }) {
  return (
    <div
      style={{
        background: T.paper,
        border: `1px solid ${T.hair}`,
        borderRadius: 4,
        padding: 18,
        position: "relative",
        ...style,
      }}
    >
      {children}
    </div>
  );
}

function SourceTypeBadge({ type }) {
  const map = {
    AUTHORITATIVE_BOTANICAL_SOURCE: { label: "Authoritative botanical source", color: T.verified },
    SUPPORTING_BIODIVERSITY_SOURCE: { label: "Supporting biodiversity source", color: T.brass },
    SUPPORTING_IDENTIFICATION_SOURCE: { label: "Supporting identification source", color: T.brass },
    AI_IDENTIFICATION: { label: "AI identification", color: "#6b6152" },
    USER_INFORMATION: { label: "User observation", color: "#6b6152" },
    EXPERT_VERIFICATION: { label: "Expert verification", color: T.verified },
  };
  const m = map[type] || map.AI_IDENTIFICATION;
  return (
    <span
      style={{
        fontFamily: "JetBrains Mono, monospace",
        fontSize: 10,
        letterSpacing: 0.4,
        color: m.color,
        border: `1px solid ${m.color}55`,
        borderRadius: 3,
        padding: "2px 6px",
        textTransform: "uppercase",
      }}
    >
      {m.label}
    </span>
  );
}

function Confidence({ level }) {
  const colors = { High: T.verified, Medium: T.partial, Low: T.unverified };
  return (
    <span style={{ color: colors[level] || T.moss, fontWeight: 700 }}>{level}</span>
  );
}

/* ------------------------------------------------------------------ */
/*  SOURCES & EVIDENCE DRAWER                                          */
/* ------------------------------------------------------------------ */
function SourcesDrawer({ sources }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ marginTop: 10 }}>
      <button
        onClick={() => setOpen((o) => !o)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          background: "none",
          border: "none",
          color: T.forest,
          fontFamily: "Inter, sans-serif",
          fontWeight: 600,
          fontSize: 13,
          cursor: "pointer",
          padding: "6px 0",
        }}
      >
        <HelpCircle size={15} />
        Why do we say this?
        <ChevronDown
          size={14}
          style={{ transform: open ? "rotate(180deg)" : "none", transition: "transform 0.15s" }}
        />
      </button>
      {open && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 8 }}>
          {sources.map((s, i) => (
            <div
              key={i}
              style={{
                border: `1px dashed ${T.hair}`,
                borderRadius: 3,
                padding: 12,
                background: T.paperDeep,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8, flexWrap: "wrap" }}>
                <div style={{ fontFamily: "Fraunces, serif", fontSize: 14.5, color: T.ink, fontWeight: 600 }}>
                  {s.name}
                </div>
                <SourceTypeBadge type={s.type} />
              </div>
              <div style={{ fontFamily: "JetBrains Mono, monospace", fontSize: 11, color: "#5a5340", marginTop: 8, lineHeight: 1.7 }}>
                <div>
                  <span style={{ color: T.moss }}>Source URL: </span>
                  <a href={s.url} target="_blank" rel="noreferrer" style={{ color: T.forest }}>
                    {s.url ? s.url.replace(/^https?:\/\//, "") : "—"}
                  </a>
                </div>
                <div>
                  <span style={{ color: T.moss }}>Retrieved: </span>
                  {new Date(s.retrievedAt).toLocaleString()}
                </div>
                <div>
                  <span style={{ color: T.moss }}>Result: </span>
                  {s.error
                    ? `Request failed — ${s.error}`
                    : s.matched
                    ? "Match found"
                    : "No match found"}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  BOTTOM NAV                                                          */
/* ------------------------------------------------------------------ */
function BottomNav({ screen, setScreen }) {
  const items = [
    { id: "home", label: "Home", Icon: HomeIcon },
    { id: "garden", label: "Garden", Icon: Sprout },
    { id: "scan", label: "Scan", Icon: ScanLine },
    { id: "sources", label: "Methods", Icon: BookOpen },
  ];
  return (
    <div
      style={{
        position: "sticky",
        bottom: 0,
        display: "flex",
        borderTop: `1px solid ${T.hair}`,
        background: T.paper,
        padding: "8px 6px calc(8px + env(safe-area-inset-bottom))",
      }}
    >
      {items.map(({ id, label, Icon }) => {
        const active = screen === id;
        return (
          <button
            key={id}
            onClick={() => setScreen(id)}
            style={{
              flex: 1,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 3,
              background: "none",
              border: "none",
              padding: "6px 0",
              cursor: "pointer",
              color: active ? T.forest : "#948a70",
            }}
          >
            <Icon size={19} strokeWidth={active ? 2.4 : 1.9} />
            <span style={{ fontFamily: "Inter, sans-serif", fontSize: 10.5, fontWeight: active ? 700 : 500 }}>
              {label}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  APP                                                                 */
/* ------------------------------------------------------------------ */
export default function GacherKotha() {
  const [screen, setScreen] = useState("home");
  const [garden, setGarden] = useState([]); // in-memory plant memory (session only)
  const [activePlantId, setActivePlantId] = useState(null);

  return (
    <div
      style={{
        maxWidth: 440,
        margin: "0 auto",
        minHeight: 640,
        background: T.paper,
        display: "flex",
        flexDirection: "column",
        fontFamily: "Inter, sans-serif",
        color: T.ink,
        borderRadius: 10,
        overflow: "hidden",
        border: `1px solid ${T.hair}`,
      }}
    >
      <style>{`
        ${FONT_IMPORT}
        * { box-sizing: border-box; }
        input, button { font-family: inherit; }
        ::selection { background: ${T.moss}55; }
      `}</style>

      <TopBar screen={screen} setScreen={setScreen} />

      <div style={{ flex: 1, overflowY: "auto", padding: "18px 18px 8px" }}>
        {screen === "home" && <HomeScreen garden={garden} setScreen={setScreen} />}
        {screen === "scan" && (
          <ScanScreen
            onSaved={(plant) => {
              setGarden((g) => [plant, ...g]);
              setActivePlantId(plant.id);
              setScreen("plant");
            }}
          />
        )}
        {screen === "garden" && (
          <GardenScreen
            garden={garden}
            onOpen={(id) => {
              setActivePlantId(id);
              setScreen("plant");
            }}
            setScreen={setScreen}
          />
        )}
        {screen === "plant" && (
          <PlantScreen
            plant={garden.find((p) => p.id === activePlantId)}
            onUpdate={(updated) =>
              setGarden((g) => g.map((p) => (p.id === updated.id ? updated : p)))
            }
            setScreen={setScreen}
          />
        )}
        {screen === "sources" && <SourcesMethodologyScreen />}
      </div>

      <BottomNav screen={screen} setScreen={setScreen} />
    </div>
  );
}

function TopBar({ screen, setScreen }) {
  const titles = {
    home: null,
    scan: "Scan a plant",
    garden: "Your Garden",
    plant: "Plant Record",
    sources: "Sources & Methodology",
  };
  const title = titles[screen];
  return (
    <div
      style={{
        background: T.forest,
        color: T.paper,
        padding: "16px 18px",
        display: "flex",
        alignItems: "center",
        gap: 10,
      }}
    >
      {title ? (
        <button
          onClick={() => setScreen(screen === "plant" ? "garden" : "home")}
          style={{ background: "none", border: "none", color: T.paper, cursor: "pointer", padding: 0 }}
        >
          <ArrowLeft size={19} />
        </button>
      ) : (
        <Leaf size={20} />
      )}
      <div style={{ fontFamily: "Fraunces, serif", fontWeight: 600, fontSize: title ? 17 : 19 }}>
        {title || "Gacher Kotha"}
      </div>
      {!title && (
        <span style={{ marginLeft: "auto", fontFamily: "JetBrains Mono, monospace", fontSize: 10.5, opacity: 0.7 }}>
          Plant Tales
        </span>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  HOME                                                                */
/* ------------------------------------------------------------------ */
function HomeScreen({ garden, setScreen }) {
  const checks = garden.reduce((n, p) => n + p.timeline.length, 0);
  const earliest = garden.length
    ? Math.min(...garden.map((p) => new Date(p.createdAt).getTime()))
    : null;
  const days = earliest ? Math.max(1, Math.ceil((Date.now() - earliest) / 86400000)) : 0;

  return (
    <div>
      <div style={{ fontFamily: "Fraunces, serif", fontSize: 22, fontWeight: 600, marginBottom: 4 }}>
        Good evening, Plant Parent 🌱
      </div>
      <div style={{ fontSize: 13.5, color: "#5a5340", lineHeight: 1.6, marginBottom: 16 }}>
        Know what changed. Your plants have stories — let AI help you read them, with real
        botanical sources standing behind every fact.
      </div>

      <button
        onClick={() => setScreen("scan")}
        style={{
          width: "100%",
          background: T.forest,
          color: T.paper,
          border: "none",
          borderRadius: 6,
          padding: "14px 16px",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          gap: 8,
          fontWeight: 700,
          fontSize: 14.5,
          cursor: "pointer",
          marginBottom: 20,
        }}
      >
        <Camera size={17} /> Scan my plant
      </button>

      <SectionLabel>Your Garden</SectionLabel>
      <div style={{ display: "flex", gap: 10, marginBottom: 22 }}>
        {[
          ["Plants", garden.length],
          ["Checks", checks],
          ["Days tracked", days],
        ].map(([label, val]) => (
          <SpecimenCard key={label} style={{ flex: 1, textAlign: "center", padding: "14px 8px" }}>
            <div style={{ fontFamily: "Fraunces, serif", fontSize: 24, fontWeight: 600, color: T.forest }}>
              {val}
            </div>
            <div style={{ fontSize: 11, color: "#847a5f", marginTop: 2 }}>{label}</div>
          </SpecimenCard>
        ))}
      </div>

      <SectionLabel>Today's Plant Insight</SectionLabel>
      {garden.length === 0 ? (
        <SpecimenCard>
          <div style={{ fontSize: 13.5, color: "#5a5340" }}>
            Scan a plant to receive your first insight.
          </div>
        </SpecimenCard>
      ) : (
        <SpecimenCard>
          <div style={{ fontSize: 13.5, color: "#5a5340" }}>
            {garden[0].name} is the newest addition to your garden — open its record to see
            verified facts and sources.
          </div>
        </SpecimenCard>
      )}

      <div
        style={{
          marginTop: 22,
          fontSize: 11.5,
          color: "#847a5f",
          textAlign: "center",
          fontStyle: "italic",
        }}
      >
        AI observations are indications, not a diagnosis.
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  SCAN                                                                */
/* ------------------------------------------------------------------ */
function ScanScreen({ onSaved }) {
  const [image, setImage] = useState(null); // {base64, preview, mediaType, width, height}
  const [qualityIssue, setQualityIssue] = useState(null);
  const [phase, setPhase] = useState("upload"); // upload | identifying | verifying | result | error | manual
  const [candidates, setCandidates] = useState(null);
  const [chosen, setChosen] = useState(null); // {candidate, verification}
  const [healthAssessment, setHealthAssessment] = useState(null);
  const [errorMsg, setErrorMsg] = useState(null);
  const [manualQuery, setManualQuery] = useState("");
  const [manualResults, setManualResults] = useState(null);
  const [manualLoading, setManualLoading] = useState(false);
  const fileRef = useRef(null);

  const handleFile = async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    setErrorMsg(null);
    try {
      const img = await fileToResizedBase64(file);
      setImage(img);
      if (img.width < 250 || img.height < 250) {
        setQualityIssue(
          "This photo is quite small or low-resolution. Identification may be less reliable."
        );
      } else {
        setQualityIssue(null);
      }
      setPhase("upload");
      setCandidates(null);
      setChosen(null);
      setHealthAssessment(null);
    } catch (e) {
      setErrorMsg("Could not read that image. Please try another photo.");
    }
  };

  const runIdentification = async () => {
    if (!image) return;
    setPhase("identifying");
    setErrorMsg(null);
    try {
      const prompt = `You are assisting a plant identification app. Look at this photograph and identify the plant.
Respond with ONLY a JSON object, no other text, in this exact shape:
{
  "isPlant": true|false,
  "imageQuality": "adequate" | "blurry" | "too_dark" | "obstructed" | "no_plant_visible",
  "candidates": [
    {"scientificName": "Genus species", "commonName": "string or null", "confidence": "High"|"Medium"|"Low", "evidence": "short reason based on visible features"}
  ],
  "healthNotes": {"possibleIssue": "string or null describing visible symptoms only, or null if plant looks healthy or assessment isn't possible", "severity": "Low"|"Medium"|"High"|null, "confidence": "High"|"Medium"|"Low"|null}
}
Give up to 3 candidates ordered by confidence, only if isPlant is true. If the image does not clearly show a plant, or is too blurry/dark/obstructed to identify, set isPlant accordingly, candidates to an empty array, and explain via imageQuality. Be honest about uncertainty — do not force a single confident answer if the photo is ambiguous.`;

      const text = await callClaude([
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: image.mediaType, data: image.base64 } },
            { type: "text", text: prompt },
          ],
        },
      ], { maxTokens: 1000 });

      const parsed = parseJSONLoose(text);
      if (!parsed) throw new Error("Could not interpret the AI response.");

      if (!parsed.isPlant || !parsed.candidates || parsed.candidates.length === 0) {
        setErrorMsg(
          parsed.imageQuality === "no_plant_visible"
            ? "We couldn't find a plant in this photograph."
            : "Please upload a clearer photograph showing the leaves, stem, flowers or whole plant."
        );
        setPhase("error");
        return;
      }

      setCandidates(parsed.candidates);
      setHealthAssessment(parsed.healthNotes || null);
      setPhase("verifying");

      if (parsed.candidates.length > 1) {
        // Ambiguous — let the user pick, still show verification per-candidate on demand.
        setPhase("choose");
        return;
      }

      const v = await verifyCandidate(parsed.candidates[0]);
      setChosen({ candidate: parsed.candidates[0], verification: v, source: "ai" });
      setPhase("result");
    } catch (e) {
      setErrorMsg("Identification failed — " + e.message + ". Please try again.");
      setPhase("error");
    }
  };

  const chooseCandidate = async (c) => {
    setPhase("identifying");
    try {
      const v = await verifyCandidate(c);
      setChosen({ candidate: c, verification: v, source: "ai" });
      setPhase("result");
    } catch (e) {
      setErrorMsg("Verification failed — " + e.message);
      setPhase("error");
    }
  };

  const runManualSearch = async () => {
    if (!manualQuery.trim()) return;
    setManualLoading(true);
    setManualResults(null);
    try {
      const [gbif, powo] = await Promise.all([
        fetch(
          `https://api.gbif.org/v1/species/search?q=${encodeURIComponent(manualQuery)}&rank=SPECIES&highertaxon_key=6&limit=6`
        ).then((r) => (r.ok ? r.json() : Promise.reject(new Error("GBIF search failed")))),
        verifyWithPOWO(manualQuery),
      ]);
      const results = (gbif.results || []).map((r) => ({
        scientificName: r.canonicalName || r.scientificName,
        commonName: r.vernacularName || null,
        family: r.family || null,
      }));
      setManualResults({ results, powoOk: powo.ok });
    } catch (e) {
      setManualResults({ results: [], error: e.message });
    }
    setManualLoading(false);
  };

  const selectManual = async (r) => {
    setPhase("identifying");
    try {
      const candidate = { scientificName: r.scientificName, commonName: r.commonName, confidence: null, evidence: "User selected via manual search" };
      const v = await verifyCandidate(candidate);
      setChosen({ candidate, verification: v, source: "manual" });
      setPhase("result");
    } catch (e) {
      setErrorMsg("Verification failed — " + e.message);
      setPhase("error");
    }
  };

  const reset = () => {
    setImage(null);
    setQualityIssue(null);
    setPhase("upload");
    setCandidates(null);
    setChosen(null);
    setHealthAssessment(null);
    setErrorMsg(null);
    setManualResults(null);
    setManualQuery("");
  };

  return (
    <div>
      {phase !== "result" && (
        <>
          <div
            onClick={() => fileRef.current && fileRef.current.click()}
            style={{
              border: `2px dashed ${T.hair}`,
              borderRadius: 8,
              height: 220,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexDirection: "column",
              gap: 8,
              cursor: "pointer",
              background: image ? "transparent" : T.paperDeep,
              overflow: "hidden",
              marginBottom: 12,
            }}
          >
            {image ? (
              <img src={image.preview} alt="upload preview" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
            ) : (
              <>
                <Upload size={26} color={T.moss} />
                <div style={{ fontSize: 13, color: "#5a5340" }}>Tap to upload a photo</div>
              </>
            )}
          </div>
          <input ref={fileRef} type="file" accept="image/*" onChange={handleFile} style={{ display: "none" }} />

          {qualityIssue && (
            <div style={{ display: "flex", gap: 8, fontSize: 12.5, color: T.partial, marginBottom: 10, alignItems: "flex-start" }}>
              <AlertTriangle size={14} style={{ marginTop: 1, flexShrink: 0 }} />
              {qualityIssue}
            </div>
          )}
        </>
      )}

      {phase === "upload" && image && (
        <button onClick={runIdentification} style={primaryBtn}>
          Identify this plant
        </button>
      )}

      {(phase === "identifying" || phase === "verifying") && (
        <div style={{ textAlign: "center", padding: "24px 0", color: "#5a5340", fontSize: 13.5 }}>
          <RefreshCw size={20} className="spin" style={{ animation: "spin 1.2s linear infinite" }} />
          <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
          <div style={{ marginTop: 8 }}>
            {phase === "identifying" ? "Analyzing the photograph…" : "Checking authoritative sources…"}
          </div>
        </div>
      )}

      {phase === "choose" && candidates && (
        <div>
          <SectionLabel>Multiple candidates found</SectionLabel>
          <div style={{ fontSize: 13, color: "#5a5340", marginBottom: 10 }}>
            Identification uncertain — please choose the closest match, or upload another photograph.
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {candidates.map((c, i) => (
              <button
                key={i}
                onClick={() => chooseCandidate(c)}
                style={{
                  textAlign: "left",
                  border: `1px solid ${T.hair}`,
                  borderRadius: 6,
                  padding: 12,
                  background: T.paper,
                  cursor: "pointer",
                }}
              >
                <div style={{ fontFamily: "Fraunces, serif", fontStyle: "italic", fontWeight: 600 }}>
                  {c.scientificName}
                </div>
                <div style={{ fontSize: 12, color: "#5a5340" }}>{c.commonName || "No common name given"}</div>
                <div style={{ fontSize: 11.5, marginTop: 4 }}>
                  Confidence: <Confidence level={c.confidence} />
                </div>
              </button>
            ))}
          </div>
          <button onClick={reset} style={secondaryBtn}>Upload another photograph</button>
        </div>
      )}

      {phase === "error" && (
        <div>
          <SpecimenCard style={{ borderColor: T.unverified }}>
            <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
              <XCircle size={18} color={T.unverified} style={{ flexShrink: 0, marginTop: 1 }} />
              <div style={{ fontSize: 13.5, color: T.ink }}>{errorMsg}</div>
            </div>
          </SpecimenCard>
          <button onClick={runIdentification} style={secondaryBtn}>
            <RefreshCw size={14} style={{ marginRight: 6 }} /> Try again
          </button>
          <button onClick={() => setPhase("manual")} style={secondaryBtn}>
            <Search size={14} style={{ marginRight: 6 }} /> Search plant manually
          </button>
        </div>
      )}

      {phase === "manual" && (
        <div>
          <SectionLabel>Manual search</SectionLabel>
          <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
            <input
              value={manualQuery}
              onChange={(e) => setManualQuery(e.target.value)}
              placeholder="Common or scientific name"
              style={{
                flex: 1,
                padding: "10px 12px",
                borderRadius: 6,
                border: `1px solid ${T.hair}`,
                background: T.paper,
                fontSize: 13.5,
              }}
            />
            <button onClick={runManualSearch} style={{ ...primaryBtn, width: "auto", padding: "0 16px" }}>
              <Search size={15} />
            </button>
          </div>
          {manualLoading && <div style={{ fontSize: 12.5, color: "#5a5340" }}>Searching GBIF…</div>}
          {manualResults && (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {manualResults.results.length === 0 && (
                <div style={{ fontSize: 12.5, color: "#5a5340" }}>No matches found.</div>
              )}
              {manualResults.results.map((r, i) => (
                <button
                  key={i}
                  onClick={() => selectManual(r)}
                  style={{ textAlign: "left", border: `1px solid ${T.hair}`, borderRadius: 6, padding: 10, background: T.paper, cursor: "pointer" }}
                >
                  <div style={{ fontFamily: "Fraunces, serif", fontStyle: "italic", fontWeight: 600, fontSize: 13.5 }}>{r.scientificName}</div>
                  <div style={{ fontSize: 11.5, color: "#5a5340" }}>{r.family || "Family unknown"}{r.commonName ? ` · ${r.commonName}` : ""}</div>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {phase === "result" && chosen && (
        <ResultScreen
          image={image}
          candidate={chosen.candidate}
          verification={chosen.verification}
          healthAssessment={healthAssessment}
          source={chosen.source}
          onReset={reset}
          onSave={(name) => {
            const plant = {
              id: "p_" + Date.now(),
              name: name || chosen.candidate.commonName || chosen.candidate.scientificName,
              candidate: chosen.candidate,
              verification: chosen.verification,
              identificationSource: chosen.source,
              createdAt: new Date().toISOString(),
              timeline: [
                {
                  id: "t_" + Date.now(),
                  date: new Date().toISOString(),
                  photo: image.preview,
                  healthAssessment,
                  note: "Initial scan",
                },
              ],
              expertReview: { status: "not_requested" },
            };
            onSaved(plant);
          }}
        />
      )}
    </div>
  );
}

const primaryBtn = {
  width: "100%",
  background: T.forest,
  color: T.paper,
  border: "none",
  borderRadius: 6,
  padding: "12px 16px",
  fontWeight: 700,
  fontSize: 14,
  cursor: "pointer",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
};

const secondaryBtn = {
  width: "100%",
  background: "transparent",
  color: T.forest,
  border: `1px solid ${T.forest}`,
  borderRadius: 6,
  padding: "11px 16px",
  fontWeight: 600,
  fontSize: 13.5,
  cursor: "pointer",
  marginTop: 10,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
};

/* ------------------------------------------------------------------ */
/*  RESULT                                                              */
/* ------------------------------------------------------------------ */
function ResultScreen({ image, candidate, verification, healthAssessment, source, onReset, onSave }) {
  const verified = verification.status === STATUS.VERIFIED;
  return (
    <div>
      <img src={image.preview} alt="" style={{ width: "100%", borderRadius: 8, marginBottom: 14, maxHeight: 200, objectFit: "cover" }} />

      <SectionLabel>Identification Result</SectionLabel>
      <SpecimenCard style={{ marginBottom: 14 }}>
        <div style={{ fontSize: 11, color: "#847a5f", marginBottom: 2 }}>
          {source === "manual" ? "User selected" : "AI identified"} · Likely plant
        </div>
        <div style={{ fontFamily: "Fraunces, serif", fontSize: 19, fontWeight: 600 }}>
          {candidate.commonName || "Common name unavailable"}
        </div>
        <div style={{ fontFamily: "Fraunces, serif", fontStyle: "italic", fontSize: 15, color: T.moss, marginBottom: 8 }}>
          {candidate.scientificName}
        </div>
        {candidate.confidence && (
          <div style={{ fontSize: 12.5, marginBottom: 10 }}>
            AI confidence: <Confidence level={candidate.confidence} />
          </div>
        )}

        <div style={{ borderTop: `1px solid ${T.hair}`, paddingTop: 10, marginTop: 4 }}>
          <div style={{ fontSize: 11.5, fontWeight: 700, color: "#5a5340", marginBottom: 6 }}>
            BOTANICAL VERIFICATION
          </div>
          <StatusStamp status={verification.status} />
          {verified && (
            <div style={{ fontSize: 12, color: "#5a5340", marginTop: 8, lineHeight: 1.6 }}>
              Verified against:
              <br />
              Royal Botanic Gardens, Kew — Plants of the World Online (POWO)
              <br />
              GBIF Backbone Taxonomy
              <br />
              <span style={{ color: "#847a5f" }}>
                Last verified: {new Date(verification.sources[0].retrievedAt).toLocaleString()}
              </span>
            </div>
          )}
          {verification.status === STATUS.NO_AUTHORITATIVE_RECORD && (
            <div style={{ fontSize: 12, color: T.unverified, marginTop: 8 }}>
              No authoritative botanical record was found for this name.
            </div>
          )}
          {verification.status === STATUS.VERIFICATION_UNAVAILABLE && (
            <div style={{ fontSize: 12, color: "#5a5340", marginTop: 8 }}>
              Botanical verification temporarily unavailable. You can still save this as an AI
              identification and retry verification later.
            </div>
          )}
          <SourcesDrawer sources={verification.sources} />
        </div>
      </SpecimenCard>

      <SectionLabel>Verified Botanical Facts</SectionLabel>
      <SpecimenCard style={{ marginBottom: 14 }}>
        {verification.facts ? (
          <div style={{ fontSize: 13, lineHeight: 1.9 }}>
            <Fact label="Accepted name" value={verification.facts.acceptedName} italic />
            <Fact label="Family" value={verification.facts.family} />
            <Fact label="Genus" value={verification.facts.genus} />
            <Fact label="Species" value={verification.facts.species} />
            <div style={{ fontSize: 11, color: "#847a5f", marginTop: 6 }}>
              Source: {verification.facts.source}
            </div>
          </div>
        ) : (
          <div style={{ fontSize: 13, color: "#5a5340" }}>
            Not available from the selected authoritative source.
          </div>
        )}
      </SpecimenCard>

      <SectionLabel>AI Visual Assessment</SectionLabel>
      <SpecimenCard style={{ marginBottom: 14 }}>
        {healthAssessment && healthAssessment.possibleIssue ? (
          <div style={{ fontSize: 13, lineHeight: 1.7 }}>
            <div><b>Possible visible condition:</b> {healthAssessment.possibleIssue}</div>
            {healthAssessment.severity && <div><b>Severity estimate:</b> {healthAssessment.severity}</div>}
            {healthAssessment.confidence && (
              <div><b>Confidence:</b> <Confidence level={healthAssessment.confidence} /></div>
            )}
          </div>
        ) : (
          <div style={{ fontSize: 13, color: "#5a5340" }}>
            No visible issues flagged by the AI, or assessment was inconclusive.
          </div>
        )}
        <div style={{ fontSize: 11.5, fontStyle: "italic", color: "#847a5f", marginTop: 8 }}>
          This is an AI visual assessment, not a confirmed diagnosis.
        </div>
      </SpecimenCard>

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <button onClick={() => onSave(null)} style={primaryBtn}>
          <Sprout size={16} style={{ marginRight: 6 }} /> Add to My Plants
        </button>
        <button onClick={onReset} style={secondaryBtn}>Scan another photo</button>
      </div>
    </div>
  );
}

function Fact({ label, value, italic }) {
  return (
    <div>
      <span style={{ color: "#847a5f" }}>{label}: </span>
      <span style={{ fontStyle: italic ? "italic" : "normal", fontFamily: italic ? "Fraunces, serif" : "inherit" }}>
        {value || "Not available"}
      </span>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  GARDEN                                                              */
/* ------------------------------------------------------------------ */
function GardenScreen({ garden, onOpen, setScreen }) {
  if (garden.length === 0) {
    return (
      <div style={{ textAlign: "center", padding: "40px 10px", color: "#5a5340" }}>
        <Sprout size={30} color={T.moss} style={{ marginBottom: 10 }} />
        <div style={{ fontSize: 14, marginBottom: 14 }}>Your garden is empty. Scan a plant to begin its record.</div>
        <button onClick={() => setScreen("scan")} style={{ ...primaryBtn, width: "auto", padding: "10px 20px", display: "inline-flex" }}>
          <Camera size={15} style={{ marginRight: 6 }} /> Scan my plant
        </button>
      </div>
    );
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {garden.map((p) => (
        <button
          key={p.id}
          onClick={() => onOpen(p.id)}
          style={{
            display: "flex",
            gap: 12,
            alignItems: "center",
            textAlign: "left",
            border: `1px solid ${T.hair}`,
            borderRadius: 8,
            padding: 10,
            background: T.paper,
            cursor: "pointer",
          }}
        >
          <img
            src={p.timeline[0].photo}
            alt=""
            style={{ width: 56, height: 56, borderRadius: 6, objectFit: "cover", flexShrink: 0 }}
          />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontFamily: "Fraunces, serif", fontWeight: 600, fontSize: 15 }}>{p.name}</div>
            <div style={{ fontSize: 11.5, color: T.moss, fontStyle: "italic" }}>{p.candidate.scientificName}</div>
            <div style={{ marginTop: 4 }}>
              <StatusStamp status={p.verification.status} size="sm" />
            </div>
          </div>
          <ChevronRight size={16} color="#847a5f" />
        </button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  PLANT DETAIL — memory, timeline, comparison, expert review          */
/* ------------------------------------------------------------------ */
function PlantScreen({ plant, onUpdate, setScreen }) {
  const [tab, setTab] = useState("record"); // record | timeline | compare
  const [compareA, setCompareA] = useState(null);
  const [compareB, setCompareB] = useState(null);
  const [compareResult, setCompareResult] = useState(null);
  const [comparing, setComparing] = useState(false);
  const [expertNote, setExpertNote] = useState("");
  const fileA = useRef(null);
  const fileB = useRef(null);

  if (!plant) {
    return <div style={{ fontSize: 13, color: "#5a5340" }}>Plant not found. <button onClick={() => setScreen("garden")} style={{border:"none",background:"none",color:T.forest,textDecoration:"underline",cursor:"pointer"}}>Back to Garden</button></div>;
  }

  const requestExpertReview = () => {
    onUpdate({
      ...plant,
      expertReview: {
        status: "pending",
        requestedAt: new Date().toISOString(),
        note: expertNote,
        candidates: [plant.candidate],
        verificationAtRequest: plant.verification.status,
      },
    });
  };

  const runComparison = async () => {
    if (!compareA || !compareB) return;
    setComparing(true);
    setCompareResult(null);
    try {
      const text = await callClaude([
        {
          role: "user",
          content: [
            { type: "text", text: "Here is the EARLIER photo of this plant:" },
            { type: "image", source: { type: "base64", media_type: compareA.mediaType, data: compareA.base64 } },
            { type: "text", text: "Here is the LATER photo of the same plant:" },
            { type: "image", source: { type: "base64", media_type: compareB.mediaType, data: compareB.base64 } },
            {
              type: "text",
              text: `Compare these two photos of the same plant. Respond with ONLY JSON:
{"changeDetected": true|false, "changes": ["short observation", ...], "confidence": "High"|"Medium"|"Low"}
Only describe visually observable differences (growth, leaf condition, color, structure, visible damage). Do not diagnose disease or claim certainty. If you cannot tell, say changeDetected:false and explain via changes.`,
            },
          ],
        },
      ]);
      const parsed = parseJSONLoose(text);
      setCompareResult(parsed || { changeDetected: false, changes: ["Could not interpret comparison."], confidence: "Low" });
    } catch (e) {
      setCompareResult({ changeDetected: false, changes: ["Comparison unavailable — " + e.message], confidence: "Low", error: true });
    }
    setComparing(false);
  };

  return (
    <div>
      <div style={{ fontFamily: "Fraunces, serif", fontSize: 20, fontWeight: 600 }}>{plant.name}</div>
      <div style={{ fontFamily: "Fraunces, serif", fontStyle: "italic", color: T.moss, fontSize: 13.5, marginBottom: 10 }}>
        {plant.candidate.scientificName}
      </div>

      <div style={{ display: "flex", gap: 6, marginBottom: 14, borderBottom: `1px solid ${T.hair}` }}>
        {[["record", "Record"], ["timeline", "Timeline"], ["compare", "Compare"]].map(([id, label]) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            style={{
              background: "none",
              border: "none",
              padding: "8px 4px",
              marginRight: 12,
              cursor: "pointer",
              fontWeight: tab === id ? 700 : 500,
              color: tab === id ? T.forest : "#847a5f",
              borderBottom: tab === id ? `2px solid ${T.forest}` : "2px solid transparent",
              fontSize: 13,
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "record" && (
        <div>
          <SectionLabel>Botanical verification</SectionLabel>
          <SpecimenCard style={{ marginBottom: 14 }}>
            <StatusStamp status={plant.verification.status} />
            <SourcesDrawer sources={plant.verification.sources} />
          </SpecimenCard>

          <SectionLabel>Verified botanical facts</SectionLabel>
          <SpecimenCard style={{ marginBottom: 14 }}>
            {plant.verification.facts ? (
              <div style={{ fontSize: 13, lineHeight: 1.9 }}>
                <Fact label="Accepted name" value={plant.verification.facts.acceptedName} italic />
                <Fact label="Family" value={plant.verification.facts.family} />
                <Fact label="Genus" value={plant.verification.facts.genus} />
              </div>
            ) : (
              <div style={{ fontSize: 13, color: "#5a5340" }}>Not available from the selected authoritative source.</div>
            )}
          </SpecimenCard>

          <SectionLabel>Expert review</SectionLabel>
          <SpecimenCard>
            {plant.expertReview.status === "not_requested" && (
              <div>
                <div style={{ fontSize: 13, color: "#5a5340", marginBottom: 8 }}>
                  A qualified reviewer can confirm this identification. This is separate from
                  AI identification and botanical database verification.
                </div>
                <textarea
                  value={expertNote}
                  onChange={(e) => setExpertNote(e.target.value)}
                  placeholder="Optional note for the reviewer"
                  style={{ width: "100%", minHeight: 56, borderRadius: 6, border: `1px solid ${T.hair}`, padding: 8, fontSize: 12.5, marginBottom: 8, background: T.paper }}
                />
                <button onClick={requestExpertReview} style={secondaryBtn}>
                  <UserCheck size={14} style={{ marginRight: 6 }} /> Request Expert Verification
                </button>
              </div>
            )}
            {plant.expertReview.status === "pending" && (
              <div style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, color: T.partial }}>
                <Clock size={16} /> Pending expert review — requested {new Date(plant.expertReview.requestedAt).toLocaleDateString()}
              </div>
            )}
            {plant.expertReview.status === "verified" && (
              <div style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, color: T.verified, fontWeight: 700 }}>
                <CheckCircle2 size={16} /> Expert verified
              </div>
            )}
          </SpecimenCard>
        </div>
      )}

      {tab === "timeline" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {plant.timeline.map((t) => (
            <div key={t.id} style={{ display: "flex", gap: 10, borderLeft: `2px solid ${T.moss}`, paddingLeft: 12 }}>
              <img src={t.photo} alt="" style={{ width: 52, height: 52, borderRadius: 6, objectFit: "cover", flexShrink: 0 }} />
              <div>
                <div style={{ fontSize: 12, color: "#847a5f" }}>{new Date(t.date).toLocaleString()}</div>
                <div style={{ fontSize: 13, fontWeight: 600 }}>{t.note}</div>
                {t.healthAssessment && t.healthAssessment.possibleIssue && (
                  <div style={{ fontSize: 12, color: "#5a5340" }}>{t.healthAssessment.possibleIssue}</div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {tab === "compare" && (
        <div>
          <div style={{ display: "flex", gap: 10, marginBottom: 12 }}>
            <PhotoSlot label="BEFORE" file={fileA} image={compareA} onPick={setCompareA} />
            <PhotoSlot label="NOW" file={fileB} image={compareB} onPick={setCompareB} />
          </div>
          <button onClick={runComparison} disabled={!compareA || !compareB || comparing} style={{ ...primaryBtn, opacity: !compareA || !compareB ? 0.5 : 1 }}>
            {comparing ? "Comparing…" : "Compare photos"}
          </button>

          {compareResult && (
            <SpecimenCard style={{ marginTop: 14 }}>
              <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6, color: compareResult.changeDetected ? T.partial : T.moss }}>
                {compareResult.error ? "Comparison unavailable" : compareResult.changeDetected ? "Visible change detected." : "No significant visible change detected."}
              </div>
              <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, color: "#5a5340" }}>
                {(compareResult.changes || []).map((c, i) => <li key={i}>{c}</li>)}
              </ul>
              {compareResult.confidence && (
                <div style={{ fontSize: 11.5, marginTop: 6 }}>Confidence: <Confidence level={compareResult.confidence} /></div>
              )}
              <div style={{ fontSize: 11, fontStyle: "italic", color: "#847a5f", marginTop: 8 }}>
                This is an AI visual interpretation, not a confirmed diagnosis.
              </div>
            </SpecimenCard>
          )}
        </div>
      )}
    </div>
  );
}

function PhotoSlot({ label, file, image, onPick }) {
  const handle = async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const img = await fileToResizedBase64(f);
    onPick(img);
  };
  return (
    <div style={{ flex: 1 }}>
      <div style={{ fontSize: 10.5, fontWeight: 700, color: T.moss, marginBottom: 4, letterSpacing: 1 }}>{label}</div>
      <div
        onClick={() => file.current.click()}
        style={{
          height: 110,
          borderRadius: 6,
          border: `1px dashed ${T.hair}`,
          background: image ? "transparent" : T.paperDeep,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          cursor: "pointer",
          overflow: "hidden",
        }}
      >
        {image ? <img src={image.preview} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : <ImageOff size={20} color="#948a70" />}
      </div>
      <input ref={file} type="file" accept="image/*" onChange={handle} style={{ display: "none" }} />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  SOURCES & METHODOLOGY                                               */
/* ------------------------------------------------------------------ */
function SourcesMethodologyScreen() {
  const items = [
    {
      title: "AI identification is probabilistic",
      body: "Gacher Kotha's AI proposes candidate species from a photograph, ranked by confidence. It can be wrong, especially with poor photos or look-alike species — it is a starting point, never the final word.",
    },
    {
      title: "Authoritative sources verify taxonomy",
      body: "Where possible, candidate names are checked against GBIF Backbone Taxonomy and Royal Botanic Gardens, Kew's Plants of the World Online (POWO). Only facts confirmed there are shown as 'Verified Botanical Facts'.",
    },
    {
      title: "GBIF & iNaturalist provide supporting evidence",
      body: "These are large, community- and institution-fed biodiversity databases. They support an identification but are not treated as equal in authority to Kew/POWO for taxonomic acceptance.",
    },
    {
      title: "Plant-health analysis is an AI assessment",
      body: "Visible symptoms, growth comparisons, and possible issues are AI interpretations of a photograph — not a diagnosis from a plant pathologist.",
    },
    {
      title: "Expert verification is separate",
      body: "A 'Request Expert Verification' only shows as complete once an actual qualified reviewer has examined the record. It is never simulated.",
    },
    {
      title: "This build is a demo",
      body: "This is a standalone demonstration of the architecture: real calls to GBIF, POWO and iNaturalist's public APIs, and to Claude for identification. Plant records live only in this browser session — a production version would persist them in a secured database.",
    },
  ];
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {items.map((it, i) => (
        <SpecimenCard key={i}>
          <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
            <Info size={16} color={T.moss} style={{ marginTop: 2, flexShrink: 0 }} />
            <div>
              <div style={{ fontWeight: 700, fontSize: 13.5, marginBottom: 4 }}>{it.title}</div>
              <div style={{ fontSize: 12.5, color: "#5a5340", lineHeight: 1.6 }}>{it.body}</div>
            </div>
          </div>
        </SpecimenCard>
      ))}
      <div style={{ display: "flex", gap: 6, fontSize: 11.5, color: "#847a5f", justifyContent: "center", marginTop: 4 }}>
        <ExternalLink size={12} />
        <a href="https://powo.science.kew.org" target="_blank" rel="noreferrer" style={{ color: T.forest }}>powo.science.kew.org</a>
        ·
        <a href="https://www.gbif.org" target="_blank" rel="noreferrer" style={{ color: T.forest }}>gbif.org</a>
        ·
        <a href="https://www.inaturalist.org" target="_blank" rel="noreferrer" style={{ color: T.forest }}>inaturalist.org</a>
      </div>
    </div>
  );
}
