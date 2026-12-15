"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { EXTRA_SEAT_CONFIG, formatNgn, hasPlanFeature, PLAN_CONFIG } from "@clipstack/shared";
import { ThemeToggle } from "@/components/ThemeToggle";

const TESTIMONIALS = [
  {
    quote:
      '"ClipStack turned a 45-minute podcast recording into six clean clips we published without opening Premiere."',
    name: "Maya Chen",
    role: "Host, Founder Signals Podcast",
    badge: "Single + Remix • Est. 88/100",
  },
  {
    quote:
      '"Dragging Start and End handles right on the transcript stopped every clip from cutting off mid-thought."',
    name: "Daniel Okafor",
    role: "Creator & Coding Educator",
    badge: "Clean Boundaries • 16:9 & 9:16",
  },
  {
    quote:
      '"Our two editors and I share one Starter pool, Brand Kit logo overlay, and export clean 1080p MP4s in minutes."',
    name: "Sofia Alvarez",
    role: "Lead Producer, Fieldnote Media",
    badge: "Team Pool • Commercial Rights",
  },
];

const WORKFLOW_MODES = [
  {
    id: "cuts",
    label: "Clean Cuts",
    items: ["✳ Thought Cuts", "✳ Transcript Handles", "✳ Stitched Remixes", "✳ Word Edits"],
  },
  {
    id: "reframe",
    label: "Auto Reframe",
    items: ["✳ Speaker Track", "✳ Moving Subject 4K", "✳ 9:16 · 1:1 · 16:9", "✳ Fit + Blur"],
  },
  {
    id: "publish",
    label: "Publish Ready",
    items: ["✳ Brand Kits", "✳ Karaoke Captions", "✳ Social Packaging", "✳ Zero Watermark"],
  },
] as const;

export function LandingPageClient() {
  const router = useRouter();
  const [activeAction, setActiveAction] = useState<
    "export" | "track" | "brandkit"
  >("export");
  const [quoteIdx, setQuoteIdx] = useState(0);
  const [workflowTab, setWorkflowTab] = useState<"cuts" | "reframe" | "publish">(
    "reframe",
  );
  const [quickTitle, setQuickTitle] = useState("");
  const [quickUrl, setQuickUrl] = useState("");

  const activeQuote = TESTIMONIALS[quoteIdx]!;
  const activeWorkflow =
    WORKFLOW_MODES.find((w) => w.id === workflowTab) ?? WORKFLOW_MODES[1];

  const handleQuickLaunch = (e: FormEvent) => {
    e.preventDefault();
    const params = new URLSearchParams();
    if (quickUrl.trim()) params.set("link", quickUrl.trim());
    if (quickTitle.trim()) params.set("title", quickTitle.trim());
    const qs = params.toString();
    router.push(qs ? `/dashboard?${qs}` : "/dashboard");
  };

  return (
    <div id="top">
      {/* NAV */}
      <header className="lp-nav">
        <a className="lp-logo" href="#top">
          ClipStack<span>.</span>
        </a>
        <nav className="lp-nav__links">
          <a href="#gallery">Examples</a>
          <a href="#workflow">Workflow</a>
          <a href="#media">Showcase</a>
          <a href="#pricing">Pricing</a>
          <Link href="/dashboard">Studio</Link>
        </nav>
        <div className="flex items-center gap-2.5">
          <ThemeToggle />
          <Link className="lp-btn lp-btn--dark lp-btn--sm" href="/dashboard">
            Start Free
          </Link>
        </div>
      </header>

      <main>
        {/* HERO */}
        <section className="lp-hero">
          <Link className="lp-chip" href="/dashboard">
            <i className="lp-dot" /> Clip from <b>Uploads, Drive &amp; Dropbox</b>
          </Link>

          <p className="lp-hero__proof">
            <span className="lp-avatars">
              <i className="lp-av lp-av1" />
              <i className="lp-av lp-av2" />
              <i className="lp-av lp-av3" />
            </span>
            Built for talking-head creators &amp; lean teams.
          </p>

          <h1 className="lp-hero__title">
            <span className="lp-row">
              <span className="lp-ink">AI</span>
              <span className="lp-pill">9:16 · 4K</span>
              <span className="lp-coral">Video Clips</span>
            </span>
            <span className="lp-row">
              <span className="lp-mute">from</span>
              <span className="lp-ink">Long Videos</span>
            </span>
            <span className="lp-row">
              <span className="lp-mute">ready to</span>
              <span className="lp-ink">Publish</span>
            </span>
          </h1>

          <p className="lp-hero__sub">
            ClipStack turns video uploads and direct Drive/Dropbox links into
            clean-boundary single clips and stitched remixes with speaker
            tracking, draggable transcript handles, and watermark-free exports.
          </p>

          <div className="lp-hero__cta">
            <Link className="lp-btn lp-btn--dark" href="/dashboard">
              Start Clipping Free <span aria-hidden="true">→</span>
            </Link>
            <a className="lp-btn lp-btn--light" href="#gallery">
              Browse Examples
            </a>
          </div>

          <div className="lp-stage" id="gallery">
            <figure className="lp-tile lp-tile--left">
              <div className="lp-tile__img lp-img-retro" />
              <figcaption>
                <span>STUDIO.MP4</span>
                <em>Uploaded</em>
              </figcaption>
            </figure>

            <figure className="lp-tile lp-tile--right">
              <div className="lp-tile__img lp-img-dusk" />
              <figcaption>
                <span>Stitched Remix</span>
                <em>Est. 88/100</em>
              </figcaption>
            </figure>

            <div className="lp-slots">
              <div className="lp-slots__head">
                <span>Clean clip boundaries</span>
                <span>6 / 6 snapped</span>
              </div>
              <div className="lp-slots__row">
                <i className="lp-slot lp-s1" />
                <i className="lp-slot lp-s2" />
                <i className="lp-slot lp-s3" />
                <i className="lp-slot lp-s4" />
              </div>
            </div>

            <div className="lp-actions">
              <button
                type="button"
                onClick={() => setActiveAction("export")}
                className={`lp-act ${activeAction === "export" ? "lp-act--on" : ""}`}
              >
                ▶ Export 4K MP4
              </button>
              <button
                type="button"
                onClick={() => setActiveAction("track")}
                className={`lp-act ${activeAction === "track" ? "lp-act--on" : ""}`}
              >
                ◔ Speaker Track
              </button>
              <button
                type="button"
                onClick={() => setActiveAction("brandkit")}
                className={`lp-act ${activeAction === "brandkit" ? "lp-act--on" : ""}`}
              >
                ◌ Brand Kit
              </button>
            </div>
          </div>

          <ul className="lp-pillars">
            <li>STUDIO.MP4</li>
            <li>Clean Cuts</li>
            <li>Speaker Track</li>
            <li>Brand Kits</li>
            <li>4K Export</li>
          </ul>
        </section>

        {/* CROSSED RIBBONS */}
        <section className="lp-ribbons" aria-hidden="true">
          <div className="lp-ribbon lp-ribbon--coral">
            <div className="lp-ribbon__track">
              <span>
                Clean Boundaries — Auto Speaker Tracking — Watermark-Free
                Exports —
              </span>
              <span>
                Clean Boundaries — Auto Speaker Tracking — Watermark-Free
                Exports —
              </span>
              <span>
                Clean Boundaries — Auto Speaker Tracking — Watermark-Free
                Exports —
              </span>
              <span>
                Clean Boundaries — Auto Speaker Tracking — Watermark-Free
                Exports —
              </span>
            </div>
          </div>
          <div className="lp-ribbon lp-ribbon--black">
            <div className="lp-ribbon__track lp-ribbon__track--rev">
              <span>Upload — Trim — Remix — Export —</span>
              <span>Upload — Trim — Remix — Export —</span>
              <span>Upload — Trim — Remix — Export —</span>
              <span>Upload — Trim — Remix — Export —</span>
              <span>Upload — Trim — Remix — Export —</span>
              <span>Upload — Trim — Remix — Export —</span>
            </div>
          </div>
        </section>

        {/* INTRO STATEMENT */}
        <section className="lp-intro">
          <p className="lp-script">( from raw video to clips )</p>
          <h2 className="lp-statement">
            ClipStack moves creators from long recording to publish-ready clips
            — with word-synced cuts, reframing, and captions already in the
            loop.
          </h2>
        </section>

        {/* STATS + TESTIMONIAL */}
        <section className="lp-proof">
          <p className="lp-script">( Why creators use ClipStack )</p>
          <div className="lp-proof__grid">
            <aside className="lp-stats">
              <div>
                <strong>0 cr</strong>
                <span>Re-edits &amp; re-exports</span>
              </div>
              <div>
                <strong>3</strong>
                <span>Aspect ratios (9:16, 1:1, 16:9)</span>
              </div>
              <div>
                <strong>4K</strong>
                <span>Max watermark-free export</span>
              </div>
            </aside>

            <article className="lp-quote">
              <span className="lp-quote__count">
                {quoteIdx + 1} / 0{TESTIMONIALS.length}
              </span>
              <div className="lp-quote__mock">
                <p className="font-mono-tech text-[10px] font-bold uppercase tracking-wider text-[#f2503f]">
                  Edit Timeline v1.0
                </p>
                <p className="mt-2 text-xs font-semibold text-[#111111]">
                  {activeQuote.badge}
                </p>
                <div className="mt-4 flex gap-1.5">
                  <span className="h-2 w-12 rounded-full bg-[#111111]" />
                  <span className="h-2 w-8 rounded-full bg-[#f2503f]" />
                  <span className="h-2 w-10 rounded-full bg-black/20" />
                </div>
              </div>
              <blockquote>{activeQuote.quote}</blockquote>
              <div className="lp-quote__who">
                <i className="lp-av lp-av4" />
                <div>
                  <b>{activeQuote.name}</b>
                  <small>{activeQuote.role}</small>
                </div>
              </div>
              <div className="lp-quote__nav">
                <button
                  type="button"
                  aria-label="Previous"
                  onClick={() =>
                    setQuoteIdx(
                      (i) => (i - 1 + TESTIMONIALS.length) % TESTIMONIALS.length,
                    )
                  }
                >
                  ←
                </button>
                <button
                  type="button"
                  className="on"
                  aria-label="Next"
                  onClick={() =>
                    setQuoteIdx((i) => (i + 1) % TESTIMONIALS.length)
                  }
                >
                  →
                </button>
              </div>
            </article>
          </div>
        </section>

        {/* SHOWCASE STACK */}
        <section className="lp-showcase" id="media">
          <p className="lp-script">( Clipped with ClipStack )</p>

          <article className="lp-case lp-case--ember">
            <p className="lp-case__desc">
              Standalone highlights snapped cleanly to sentence boundaries, with
              automatic 9:16 speaker tracking.
            </p>
            <figure className="lp-case__card">
              <div className="lp-case__img lp-img-peak" />
              <figcaption>
                <b>Single Clips</b>
                <small>▷ Clean boundaries · Est. 84/100</small>
              </figcaption>
            </figure>
            <dl className="lp-case__meta">
              <dt>Input</dt>
              <dd>Video upload or Drive/Dropbox</dd>
              <dt>Reframe</dt>
              <dd>Speaker Tracking</dd>
              <dt>Output</dt>
              <dd>Watermark-free 1080p</dd>
            </dl>
            <h3 className="lp-case__name">Single Clips</h3>
          </article>

          <article className="lp-case lp-case--forest">
            <p className="lp-case__desc">
              Combine scattered points from long talks into tight multi-cut
              stories using draggable transcript handles.
            </p>
            <figure className="lp-case__card">
              <div className="lp-case__img lp-img-room" />
              <figcaption>
                <b>Stitched Remixes</b>
                <small>▷ 4 Cuts · Packaging Ready</small>
              </figcaption>
            </figure>
            <dl className="lp-case__meta">
              <dt>Input</dt>
              <dd>Prompt-guided remix</dd>
              <dt>Editor</dt>
              <dd>[ Start / End ] handles</dd>
              <dt>Output</dt>
              <dd>9:16, 1:1 &amp; 16:9 + SRT</dd>
            </dl>
            <h3 className="lp-case__name">Remixed</h3>
          </article>

          <article className="lp-case lp-case--ink">
            <p className="lp-case__desc">
              Per-frame moving-subject crop paths, custom Brand Kit logos, and
              shared team credit pools exported in 4K.
            </p>
            <figure className="lp-case__card">
              <div className="lp-case__img lp-img-rocket" />
              <figcaption>
                <b>Studio Pro Track</b>
                <small>▷ Moving subject · 4K</small>
              </figcaption>
            </figure>
            <dl className="lp-case__meta">
              <dt>Tracking</dt>
              <dd>Moving-subject path</dd>
              <dt>Brand Kit</dt>
              <dd>Logo + style_id preset</dd>
              <dt>Output</dt>
              <dd>4K Master Export</dd>
            </dl>
            <h3 className="lp-case__name">Pro 4K</h3>
          </article>
        </section>

        {/* WORKFLOW */}
        <section className="lp-workflow" id="workflow">
          <p className="lp-script">( Workflow )</p>
          <h2 className="lp-h2">What ClipStack builds</h2>
          <div className="lp-wf-tabs">
            {WORKFLOW_MODES.map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setWorkflowTab(tab.id)}
                className={workflowTab === tab.id ? "on" : ""}
              >
                {workflowTab === tab.id && (
                  <i className="lp-dot lp-dot--coral" />
                )}
                {tab.label}
              </button>
            ))}
          </div>
          <div className="lp-bigmarquee" aria-hidden="true">
            <div className="lp-bigmarquee__track">
              {activeWorkflow.items.map((item) => (
                <span key={`a-${item}`}>{item}</span>
              ))}
              {activeWorkflow.items.map((item) => (
                <span key={`b-${item}`}>{item}</span>
              ))}
            </div>
          </div>
        </section>

        {/* BUILD LOOP */}
        <section className="lp-loop">
          <p className="lp-script">( Inside ClipStack )</p>
          <span className="lp-loop__ghost" aria-hidden="true">
            Clip Loop
          </span>
          <div className="lp-loop__grid">
            <div className="lp-loop__frame">
              <div className="lp-loop__bar">
                <span>clipstack / studio</span>
                <em>
                  <i className="lp-dot" /> Tracking Active
                </em>
              </div>
              <div className="lp-loop__img lp-img-ridge" />
            </div>
            <div className="lp-loop__copy">
              <h2 className="lp-h2 lp-h2--left">From raw link to publish</h2>
              <p>
                Edit rapidly on a 480p proxy while your high-res master waits in
                storage. Every trim writes exact millisecond bounds into a
                portable edit timeline rendered straight onto the original
                source — at 0 extra credits.
              </p>
              <ol className="lp-steps">
                <li>
                  <span>Upload file or paste Drive / Dropbox link</span>
                  <small>Step 01</small>
                </li>
                <li>
                  <span>Snap clean cuts &amp; score estimates</span>
                  <small>Step 02</small>
                </li>
                <li>
                  <span>Drag [ Start / End ] handles &amp; track</span>
                  <small>Step 03</small>
                </li>
                <li>
                  <span>Export watermark-free MP4 + SRT</span>
                  <small>Step 04</small>
                </li>
              </ol>
            </div>
          </div>
        </section>

        {/* HANDOFF */}
        <section className="lp-handoff">
          <p className="lp-script">( Output )</p>
          <h2 className="lp-h2">Ready to Publish</h2>
          <ul className="lp-rows">
            <li>
              <small>Clean Cuts</small>
              <strong>Thought boundaries + draggable transcript handles</strong>
              <small>All Plans</small>
            </li>
            <li>
              <small>Reframing</small>
              <strong>
                Speaker Track, 1:1 / 16:9 ratios &amp; Moving-Subject Pro
              </strong>
              <small>9:16 – 4K</small>
            </li>
            <li>
              <small>Brand &amp; Copy</small>
              <strong>
                Logo overlay, style_id presets &amp; AI packaging
              </strong>
              <small>Starter / Pro</small>
            </li>
            <li>
              <small>Team Pool</small>
              <strong>
                Shared projects, roles, invites &amp; member credit caps
              </strong>
              <small>Shared Credits</small>
            </li>
          </ul>
        </section>

        {/* PRICING */}
        <section className="lp-pricing" id="pricing">
          <p className="lp-script">( Pricing )</p>
          <h2 className="lp-h2">Compare Plans at a Glance</h2>

          {(() => {
            const extraRatios = PLAN_CONFIG.starter.allowedAspectRatios
              .filter((r) => r !== "9:16")
              .join(" & ");

            type PlanKey = "free" | "starter" | "pro";
            const cards: Array<{
              key: PlanKey;
              dark: boolean;
              popular: boolean;
              desc: string;
              footLabel: string;
              footValue: string;
              features: Array<{ label: string; included: boolean }>;
            }> = [
              {
                key: "free",
                dark: false,
                popular: false,
                desc: "Full baseline video clipper for testing real footage with no watermarks.",
                footLabel: "Use Rights",
                footValue: PLAN_CONFIG.free.commercialUse
                  ? "Commercial"
                  : "Personal only",
                features: [
                  {
                    label: `${PLAN_CONFIG.free.monthlyCredits} credits/month`,
                    included: true,
                  },
                  {
                    label: `${PLAN_CONFIG.free.baseSeats} workspace seat`,
                    included: true,
                  },
                  {
                    label: `Up to ${PLAN_CONFIG.free.maxExportResolution.toUpperCase()} export`,
                    included: true,
                  },
                  {
                    label: "No watermark on exports",
                    included: !PLAN_CONFIG.free.watermark,
                  },
                  {
                    label: "Chunked video upload + Whisper captions",
                    included: true,
                  },
                  {
                    label: "Paste-link import (Direct video, Drive, Dropbox)",
                    included: hasPlanFeature("free", "link_import"),
                  },
                  {
                    label: "AI highlight detection & clean clip boundaries",
                    included: true,
                  },
                  {
                    label: "Auto reframe 9:16 with speaker tracking",
                    included: true,
                  },
                  {
                    label: "Animated captions & timeline trim/crop editor",
                    included: true,
                  },
                  {
                    label: `${PLAN_CONFIG.free.mediaRetentionDays}-day source file retention`,
                    included: true,
                  },
                  {
                    label: `Extra aspect ratios (${extraRatios})`,
                    included: PLAN_CONFIG.free.allowedAspectRatios.length > 1,
                  },
                  {
                    label: "Commercial use rights",
                    included: PLAN_CONFIG.free.commercialUse,
                  },
                  {
                    label: "Virality Score estimate (hook, completeness, payoff)",
                    included: false,
                  },
                  {
                    label: "AI Packaging tool (titles, descriptions, hashtags)",
                    included: false,
                  },
                  {
                    label: "Team Workspace (shared pool, roles & invites)",
                    included: false,
                  },
                  {
                    label: "Custom Brand Kits (logo, fonts, caption presets)",
                    included: false,
                  },
                  {
                    label: "Per-frame Moving-Subject Tracking",
                    included: false,
                  },
                ],
              },
              {
                key: "starter",
                dark: false,
                popular: true,
                desc: "Commercial-ready 1080p clipping, Brand Kits, packaging & shared team seats.",
                footLabel: "Best For",
                footValue: "Creators & duos",
                features: [
                  {
                    label: `${PLAN_CONFIG.starter.monthlyCredits} shared credits/month`,
                    included: true,
                  },
                  {
                    label: `${PLAN_CONFIG.starter.baseSeats} seats (+$${EXTRA_SEAT_CONFIG.priceUsd}/mo extra seat)`,
                    included: true,
                  },
                  {
                    label: `Up to ${PLAN_CONFIG.starter.maxExportResolution.toUpperCase()} export`,
                    included: true,
                  },
                  {
                    label: "No watermark on exports",
                    included: !PLAN_CONFIG.starter.watermark,
                  },
                  {
                    label: "Chunked video upload + Whisper captions",
                    included: true,
                  },
                  {
                    label: "Paste-link import (Direct video, Drive, Dropbox)",
                    included: hasPlanFeature("starter", "link_import"),
                  },
                  {
                    label: "AI highlight detection & clean clip boundaries",
                    included: true,
                  },
                  {
                    label: "Auto reframe 9:16 with speaker tracking",
                    included: true,
                  },
                  {
                    label: "Animated captions & timeline trim/crop editor",
                    included: true,
                  },
                  {
                    label: "Unlimited project media retention",
                    included: PLAN_CONFIG.starter.mediaRetentionDays === null,
                  },
                  {
                    label: `Extra aspect ratios (${extraRatios})`,
                    included: PLAN_CONFIG.starter.allowedAspectRatios.length > 1,
                  },
                  {
                    label: "Commercial use rights",
                    included: PLAN_CONFIG.starter.commercialUse,
                  },
                  {
                    label: "Virality Score estimate (hook, completeness, payoff)",
                    included: true,
                  },
                  {
                    label: "AI Packaging tool (titles, descriptions, hashtags)",
                    included: true,
                  },
                  {
                    label: "Team Workspace (shared pool, roles & invites)",
                    included: true,
                  },
                  {
                    label: "Custom Brand Kits (logo, fonts, caption presets)",
                    included: true,
                  },
                  {
                    label: "Per-frame Moving-Subject Tracking",
                    included: false,
                  },
                ],
              },
              {
                key: "pro",
                dark: true,
                popular: false,
                desc: "For teams and high-output creators needing 4K masters and moving-subject tracking.",
                footLabel: "Best For",
                footValue: "Studios & teams",
                features: [
                  {
                    label: `${PLAN_CONFIG.pro.monthlyCredits} shared credits/month`,
                    included: true,
                  },
                  {
                    label: `${PLAN_CONFIG.pro.baseSeats} seats (+$${EXTRA_SEAT_CONFIG.priceUsd}/mo extra seat)`,
                    included: true,
                  },
                  {
                    label: `Up to ${PLAN_CONFIG.pro.maxExportResolution.toUpperCase()} master export`,
                    included: true,
                  },
                  {
                    label: "No watermark on exports",
                    included: !PLAN_CONFIG.pro.watermark,
                  },
                  {
                    label: "Chunked video upload + Whisper captions",
                    included: true,
                  },
                  {
                    label: "Paste-link import (Direct video, Drive, Dropbox)",
                    included: hasPlanFeature("pro", "link_import"),
                  },
                  {
                    label: "AI highlight detection & clean clip boundaries",
                    included: true,
                  },
                  {
                    label: "Auto reframe 9:16 with speaker tracking",
                    included: true,
                  },
                  {
                    label: "Animated captions & timeline trim/crop editor",
                    included: true,
                  },
                  {
                    label: "Unlimited project media retention",
                    included: PLAN_CONFIG.pro.mediaRetentionDays === null,
                  },
                  {
                    label: `Extra aspect ratios (${extraRatios})`,
                    included: PLAN_CONFIG.pro.allowedAspectRatios.length > 1,
                  },
                  {
                    label: "Commercial use rights",
                    included: PLAN_CONFIG.pro.commercialUse,
                  },
                  {
                    label: "Virality Score estimate (hook, completeness, payoff)",
                    included: true,
                  },
                  {
                    label: "AI Packaging tool (titles, descriptions, hashtags)",
                    included: true,
                  },
                  {
                    label: "Team Workspace (shared pool, roles & invites)",
                    included: true,
                  },
                  {
                    label: "Custom Brand Kits (logo, fonts, caption presets)",
                    included: true,
                  },
                  {
                    label: "Per-frame Moving-Subject Tracking",
                    included: true,
                  },
                ],
              },
            ];

            return (
              <div className="lp-pricing__grid">
                {cards.map((card) => {
                  const cfg = PLAN_CONFIG[card.key];
                  return (
                    <article
                      key={card.key}
                      className={`lp-plan ${
                        card.dark ? "lp-plan--dark" : "lp-plan--light"
                      }${card.popular ? " border-2 border-[#f2503f]/40" : ""}`}
                    >
                      <div>
                        {card.popular ? (
                          <div className="flex items-center justify-between">
                            <span className="lp-plan__icon">⌗</span>
                            <span className="font-mono-tech rounded-full bg-[#f2503f] px-2.5 py-0.5 text-[10px] font-bold uppercase text-white">
                              Most Popular
                            </span>
                          </div>
                        ) : (
                          <span className="lp-plan__icon">⌗</span>
                        )}
                        <h3>{cfg.label}</h3>
                        <p className="lp-plan__price">
                          ${cfg.priceUsd} <small>/month</small>
                        </p>
                        {cfg.priceNgn > 0 && (
                          <p
                            className={`mt-1 text-xs ${
                              card.dark ? "text-white/60" : "text-[#6f6f6d]"
                            }`}
                          >
                            {formatNgn(cfg.priceNgn)}/mo via Paystack
                          </p>
                        )}
                        <p className="lp-plan__desc">{card.desc}</p>
                        <ul className="lp-ticks">
                          {card.features.map((feat) => (
                            <li
                              key={feat.label}
                              className={feat.included ? "" : "is-off"}
                            >
                              {feat.label}
                            </li>
                          ))}
                        </ul>
                      </div>
                      <div className="lp-plan__foot">
                        <div>
                          <small>{card.footLabel}</small>
                          <b>{card.footValue}</b>
                        </div>
                        <Link
                          className={`lp-btn ${
                            card.dark ? "lp-btn--light" : "lp-btn--dark"
                          } lp-btn--sm`}
                          href={
                            card.key === "free"
                              ? "/dashboard"
                              : `/billing?plan=${card.key}`
                          }
                        >
                          {card.key === "free" ? "Start Free →" : "Subscribe →"}
                        </Link>
                      </div>
                    </article>
                  );
                })}
              </div>
            );
          })()}

          <p className="mt-5 text-center text-xs text-[#6f6f6d]">
            Extra Seat: +${EXTRA_SEAT_CONFIG.priceUsd}/mo adds +
            {EXTRA_SEAT_CONFIG.seats} seat &amp; +
            {EXTRA_SEAT_CONFIG.monthlyCredits} credits to the shared pool • 1
            credit = 1 source minute (rounded up), charged once per project •
            Re-edits &amp; re-exports cost 0 credits.
          </p>
        </section>

        {/* CTA */}
        <section className="lp-cta" id="cta">
          <div>
            <h2>Turn long video into ready clips</h2>
            <p>
              Bring an MP4 or a direct Drive / Dropbox file link. ClipStack
              handles transcription, clean cuts, reframing, captions, and 4K
              export.
            </p>
          </div>
          <form className="lp-cta__form" onSubmit={handleQuickLaunch}>
            <label>
              Project Title
              <input
                type="text"
                value={quickTitle}
                onChange={(e) => setQuickTitle(e.target.value)}
                placeholder="Podcast Ep. 14 or Keynote Highlight"
              />
            </label>
            <label>
              Direct / Drive / Dropbox Link (Starter &amp; Pro, Optional)
              <input
                type="url"
                value={quickUrl}
                onChange={(e) => setQuickUrl(e.target.value)}
                placeholder="https://drive.google.com/file/d/... or https://.../video.mp4"
              />
            </label>
            <button className="lp-btn lp-btn--white" type="submit">
              Open ClipStack Studio →
            </button>
          </form>
          <div className="lp-cta__ticker" aria-hidden="true">
            <div className="lp-cta__track">
              <span>Drive &amp; Dropbox Links</span>
              <span>Clean Cuts</span>
              <span>Speaker Track</span>
              <span>Brand Kits</span>
              <span>4K Watermark-Free</span>
              <span>Drive &amp; Dropbox Links</span>
              <span>Clean Cuts</span>
              <span>Speaker Track</span>
              <span>Brand Kits</span>
              <span>4K Watermark-Free</span>
            </div>
          </div>
        </section>
      </main>

      {/* FOOTER */}
      <footer className="lp-footer">
        <div className="lp-footer__cols">
          <div>
            <h4>Product</h4>
            <a href="#gallery">Examples</a>
            <a href="#workflow">Workflow</a>
            <a href="#media">Showcase</a>
            <a href="#pricing">Pricing</a>
          </div>
          <div>
            <h4>Studio</h4>
            <Link href="/dashboard">Dashboard</Link>
            <Link href="/settings">Brand Kit</Link>
            <Link href="/team">Team Workspace</Link>
            <Link href="/login">Sign In</Link>
          </div>
          <div>
            <h4>Rights &amp; Policies</h4>
            <Link href="/terms">Terms of Use</Link>
            <Link href="/report">Report Content</Link>
            <a href="#pricing">720p Free (No Watermark)</a>
            <a href="#pricing">4K Pro + Moving Track</a>
          </div>
        </div>
        <div className="lp-footer__bar">
          <span>© {new Date().getFullYear()} ClipStack. All rights reserved.</span>
          <span>
            Credits charged once → <b>0 cr re-exports</b>
          </span>
          <a href="#top">Back to top ↑</a>
        </div>
        <div className="lp-footer__word" aria-hidden="true">
          ClipStack
        </div>
      </footer>
    </div>
  );
}
