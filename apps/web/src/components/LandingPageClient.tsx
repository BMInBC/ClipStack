"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  EXTRA_SEAT_CONFIG,
  FOUNDER_CONTACT_EMAIL,
  formatNgn,
  hasPlanFeature,
  PLAN_CONFIG,
} from "@clipstack/shared";
import { useAuth } from "@/components/AuthProvider";
import { FounderMessageModal } from "@/components/FounderMessageModal";
import { HeroPipelineStage } from "@/components/HeroPipelineStage";
import { LogoMark } from "@/components/LogoMark";
import { ThemeToggle } from "@/components/ThemeToggle";
import { formatBytes } from "@/lib/format";
import { setPendingUploadFile } from "@/lib/pending-upload";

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

const SHOWCASE_SINGLE_CARDS = [
  {
    id: "1",
    score: "84",
    dur: "28s",
    img: "/showcase/single-1.jpg",
    caption: "after episode seven",
    title: "Why 90% of Podcasts Quit After Episode 7",
    summary: "Breaks down the editing bottleneck that stalls new shows early.",
  },
  {
    id: "2",
    score: "82",
    dur: "24s",
    img: "/showcase/single-2.jpg",
    caption: "in the first three",
    title: "The 3-Second Rule That Doubles Watch Time",
    summary: "Shows how cutting dead air at the opener keeps viewers watching.",
  },
  {
    id: "3",
    score: "80",
    dur: "34s",
    img: "/showcase/single-3.jpg",
    caption: "all you need is",
    title: "My One-Mic Desk Setup Under $200",
    summary: "Walks through the exact phone rig, mic, and lighting on her desk.",
  },
  {
    id: "4",
    score: "79",
    dur: "31s",
    img: "/showcase/single-4.jpg",
    caption: "just talk like this",
    title: "Stop Scripting Every Word on Camera",
    summary: "Why bullet points sound more natural than reading a script.",
  },
  {
    id: "5",
    score: "81",
    dur: "41s",
    img: "/showcase/single-5.jpg",
    caption: "one hour becomes six",
    title: "How One Recording Fuels a Full Week",
    summary: "Maps out turning one weekly session into daily short clips.",
  },
] as const;

const SHOWCASE_REMIX_CARDS: Array<{
  id: string;
  cuts: string;
  score: string;
  dur: string;
  img: string;
  caption: string;
  title: string;
  summary: string;
  selected?: boolean;
}> = [
  {
    id: "1",
    cuts: "3 Cuts",
    score: "80",
    dur: "38s",
    img: "/showcase/remix-1.jpg",
    caption: "habit number one",
    title: "3 Habits That Grew Our Channel Fast",
    summary: "Stitches the three growth habits mentioned across the episode.",
  },
  {
    id: "2",
    cuts: "5 Cuts",
    score: "84",
    dur: "28s",
    img: "/showcase/remix-2.jpg",
    caption: "what actually changed",
    title: "From Zero Views to Weekly Clips",
    summary: "Combines the before, turning point, and repeatable routine.",
    selected: true,
  },
  {
    id: "3",
    cuts: "4 Cuts",
    score: "84",
    dur: "26s",
    img: "/showcase/remix-3.jpg",
    caption: "never cut mid-thought",
    title: "Editing Mistakes Killing Your Retention",
    summary: "Pulls four pacing mistakes into one rapid-fire breakdown.",
  },
  {
    id: "4",
    cuts: "3 Cuts",
    score: "82",
    dur: "41s",
    img: "/showcase/remix-4.jpg",
    caption: "here's the full stack",
    title: "Desk Gear, Workflow & Posting Rhythm",
    summary: "Merges her recording setup, clipping flow, and weekly schedule.",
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
  const { firebaseUser } = useAuth();
  const [quoteIdx, setQuoteIdx] = useState(0);
  const [quotePaused, setQuotePaused] = useState(false);

  useEffect(() => {
    if (quotePaused) return;
    const timer = window.setTimeout(() => {
      setQuoteIdx((i) => (i + 1) % TESTIMONIALS.length);
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [quoteIdx, quotePaused]);
  const [workflowTab, setWorkflowTab] = useState<"cuts" | "reframe" | "publish">(
    "reframe",
  );
  const [quickUrl, setQuickUrl] = useState("");
  const [ctaFile, setCtaFile] = useState<File | null>(null);
  const [ctaDragging, setCtaDragging] = useState(false);
  const [contactOpen, setContactOpen] = useState(false);
  const [showAllFeatures, setShowAllFeatures] = useState(false);
  const ctaFileInputRef = useRef<HTMLInputElement | null>(null);

  const primaryUploadCta = firebaseUser
    ? "Upload your video"
    : "Sign up free and upload";

  const activeQuote = TESTIMONIALS[quoteIdx]!;
  const activeWorkflow =
    WORKFLOW_MODES.find((w) => w.id === workflowTab) ?? WORKFLOW_MODES[1];

  const handleQuickLaunch = (e: FormEvent) => {
    e.preventDefault();
    if (ctaFile) {
      setPendingUploadFile(ctaFile);
      router.push("/dashboard");
      return;
    }
    const params = new URLSearchParams();
    if (quickUrl.trim()) params.set("link", quickUrl.trim());
    const qs = params.toString();
    router.push(qs ? `/dashboard?${qs}` : "/dashboard");
  };

  return (
    <div id="top">
      {/* NAV */}
      <header className="lp-nav">
        <LogoMark
          href="#top"
          heightClass="h-[22px] sm:h-[26px]"
          className="lp-logo"
        />
        <nav className="lp-nav__links">
          <a href="#gallery">Examples</a>
          <a href="#how-it-works">How it works</a>
          <a href="#pricing">Pricing</a>
          <Link href={firebaseUser ? "/dashboard" : "/login"}>
            {firebaseUser ? "Dashboard" : "Log in"}
          </Link>
        </nav>
        <div className="flex items-center gap-2.5">
          <ThemeToggle />
          <Link className="lp-btn lp-btn--dark lp-nav__cta" href="/dashboard">
            Upload video
          </Link>
        </div>
      </header>

      <main>
        {/* HERO */}
        <section className="lp-hero">
          <span className="lp-chip">
            <i className="lp-dot" /> Clip from <b>Uploads, Drive &amp; Dropbox</b>
          </span>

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
              <span className="lp-ink">Turn one long video</span>
            </span>
            <span className="lp-row">
              <span className="lp-ink">into</span>
              <span className="lp-coral">clips ready</span>
              <span className="lp-ink">to</span>
              <span className="lp-ink">post.</span>
            </span>
          </h1>

          <p className="lp-hero__sub">
            Stop scrubbing through hours of footage. ClipStack finds and cuts
            the moments worth sharing, so you get captioned, vertical clips
            ready to post in minutes.
          </p>

          <div className="lp-hero__cta">
            <Link className="lp-btn lp-btn--dark" href="/dashboard">
              {primaryUploadCta} <span aria-hidden="true">→</span>
            </Link>
            <a className="lp-btn lp-btn--light" href="#gallery">
              Browse Examples
            </a>
          </div>
          <p className="mt-3 text-xs text-[#6f6f6d]">
            Free plan. No watermark. No card required.
          </p>

          <div className="lp-stage" id="gallery">
            <HeroPipelineStage />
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

            <article
              className="lp-quote"
              onMouseEnter={() => setQuotePaused(true)}
              onMouseLeave={() => setQuotePaused(false)}
              onFocus={() => setQuotePaused(true)}
              onBlur={() => setQuotePaused(false)}
            >
              <span className="lp-quote__count">
                {quoteIdx + 1} / 0{TESTIMONIALS.length}
              </span>
              <div
                key={`mock-${quoteIdx}`}
                className="lp-quote__mock lp-quote__mock--fade"
              >
                <p className="font-mono-tech text-[10px] font-bold uppercase tracking-wider text-[#f2503f]">
                  Edit Timeline v1.0
                </p>
                <p className="lp-quote__mock-badge">{activeQuote.badge}</p>
                <div className="mt-4 flex gap-1.5">
                  <span className="h-2 w-12 rounded-full bg-[#111111]" />
                  <span className="h-2 w-8 rounded-full bg-[#f2503f]" />
                  <span className="h-2 w-10 rounded-full bg-black/20" />
                </div>
              </div>
              <div key={quoteIdx} className="lp-quote__slide">
                <blockquote>{activeQuote.quote}</blockquote>
                <div className="lp-quote__who">
                  <i className="lp-av lp-av4" />
                  <div>
                    <b>{activeQuote.name}</b>
                    <small>{activeQuote.role}</small>
                  </div>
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

          <article className="lp-case lp-case--ember lp-case--ui">
            <p className="lp-case__desc">
              Standalone highlights snapped cleanly to sentence boundaries, with
              automatic 9:16 speaker tracking.
            </p>
            <figure
              className="lp-case__app"
              aria-label="ClipStack Single Clips grid preview"
            >
              <div className="lp-case__app-bar">
                <div className="lp-case__app-group">
                  <span className="lp-case__app-pill">All (9)</span>
                  <span className="lp-case__app-pill is-dark">Single (5)</span>
                  <span className="lp-case__app-pill">Remixed (4)</span>
                </div>
                <div className="lp-case__app-group">
                  <span className="lp-case__app-pill">9:16</span>
                  <span className="lp-case__app-pill">1:1</span>
                  <span className="lp-case__app-pill is-coral">16:9</span>
                  <span className="lp-case__app-pill is-dark">Captions On</span>
                </div>
              </div>
              <div className="lp-case__app-grid">
                {SHOWCASE_SINGLE_CARDS.map((card) => (
                  <div key={card.id} className="lp-case__app-card">
                    <div className="lp-case__app-thumb">
                      <img src={card.img} alt={card.title} />
                      <span className="lp-case__app-num">#{card.id}</span>
                      <div className="lp-case__app-topr">
                        <span className="lp-case__app-score">{card.score}</span>
                        <span className="lp-case__app-dur">{card.dur}</span>
                      </div>
                      <span className="lp-case__app-play" aria-hidden="true">
                        ▶
                      </span>
                      <span className="lp-case__app-ratio">16:9</span>
                      <span className="lp-case__app-cap">{card.caption}</span>
                    </div>
                    <div className="lp-case__app-body">
                      <b>{card.title}</b>
                      <p>{card.summary}</p>
                      <div className="lp-case__app-actions">
                        <span className="lp-case__app-edit">Edit Clip</span>
                        <span className="lp-case__app-exp">Export</span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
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

          <article className="lp-case lp-case--forest lp-case--ui">
            <p className="lp-case__desc">
              Combine scattered points from long talks into tight multi-cut
              stories using draggable transcript handles.
            </p>
            <figure
              className="lp-case__app"
              aria-label="ClipStack Remixed clips grid preview"
            >
              <div className="lp-case__app-bar">
                <div className="lp-case__app-group">
                  <span className="lp-case__app-pill">All (9)</span>
                  <span className="lp-case__app-pill">Single (5)</span>
                  <span className="lp-case__app-pill is-dark">Remixed (4)</span>
                </div>
                <div className="lp-case__app-group">
                  <span className="lp-case__app-pill">9:16</span>
                  <span className="lp-case__app-pill">1:1</span>
                  <span className="lp-case__app-pill is-coral">16:9</span>
                  <span className="lp-case__app-pill is-dark">Captions On</span>
                </div>
              </div>
              <div className="lp-case__app-grid">
                {SHOWCASE_REMIX_CARDS.map((card) => (
                  <div
                    key={card.id}
                    className={`lp-case__app-card${card.selected ? " is-selected" : ""}`}
                  >
                    <div className="lp-case__app-thumb">
                      <img src={card.img} alt={card.title} />
                      <div className="lp-case__app-topl">
                        <span className="lp-case__app-num">#{card.id}</span>
                        <span className="lp-case__app-cuts">{card.cuts}</span>
                      </div>
                      <div className="lp-case__app-topr">
                        <span className="lp-case__app-score">{card.score}</span>
                        <span className="lp-case__app-dur">{card.dur}</span>
                      </div>
                      <span className="lp-case__app-play" aria-hidden="true">
                        ▶
                      </span>
                      <span className="lp-case__app-ratio">16:9</span>
                      <span className="lp-case__app-cap">{card.caption}</span>
                    </div>
                    <div className="lp-case__app-body">
                      <b>{card.title}</b>
                      <p>{card.summary}</p>
                      <div className="lp-case__app-actions">
                        <span className="lp-case__app-edit">Edit Clip</span>
                        <span className="lp-case__app-exp">Export</span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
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

          <article className="lp-case lp-case--ink lp-case--ui lp-case--pro">
            <p className="lp-case__desc">
              Per-frame moving-subject crop paths, custom Brand Kit logos, and
              shared team credit pools exported in 4K.
            </p>
            <div className="lp-case__stage">
              <figure
                className="lp-case__app lp-case__app--editor"
                aria-label="ClipStack Pro 4K editor preview"
              >
                {/* Left Column: Video Preview + 1:1 Moving-Subject Track Overlay */}
                <div className="lp-case__ed-left">
                  <div className="lp-case__ed-head">
                    <span className="lp-case__app-pill is-soft">
                      480p Proxy Preview
                    </span>
                    <span className="lp-case__ed-label">
                      1:1 Moving-Subject Track
                    </span>
                  </div>

                  <div className="lp-case__ed-video">
                    <img
                      src="/showcase/pro-4k.jpg"
                      alt="Why Podcasts Stall After Episode 7"
                    />
                    <div
                      className="lp-case__ed-trackbox"
                      style={{ left: "11%", width: "56.25%" }}
                    >
                      <span className="lp-case__ed-tracktag">
                        1:1 MOVING TRACK
                      </span>
                      <span className="lp-case__app-play" aria-hidden="true">
                        ▶
                      </span>
                      <span className="lp-case__ed-cap">
                        after episode seven
                      </span>
                    </div>
                  </div>

                  <div className="lp-case__ed-bar">
                    <div className="lp-case__ed-bar-top">
                      <span className="lp-case__ed-badge">Single 1 of 5</span>
                      <span className="lp-case__ed-title">
                        Why Podcasts Stall After Episode 7
                      </span>
                      <span className="lp-case__ed-time">00:00 / 00:28</span>
                    </div>
                    <div className="lp-case__ed-scrub">
                      <i style={{ width: "36%" }} />
                    </div>
                    <div className="lp-case__ed-controls">
                      <span className="lp-case__app-pill is-dark">▶ Play</span>
                      <span className="lp-case__app-pill">Loop</span>
                      <span className="lp-case__app-pill is-outline">
                        Clip Only
                      </span>
                    </div>
                  </div>
                </div>

                {/* Right Column: Pro Controls Panel */}
                <div className="lp-case__ed-right">
                  <div className="lp-case__ed-tabs">
                    <span className="lp-case__app-pill is-dark">
                      Single Clips (5)
                    </span>
                    <span className="lp-case__app-pill">Remixed (4)</span>
                  </div>

                  <div className="lp-case__ed-ctrl-card">
                    <div className="lp-case__ed-cliphead">
                      <span className="lp-case__ed-num">#1</span>
                      <b>Why Podcasts Stall After Episode 7</b>
                      <small>28s</small>
                    </div>

                    <div className="lp-case__ed-score">
                      <span className="lp-case__app-score">84/100</span>
                      <span>Hook 8.6 · Payoff 8.4</span>
                    </div>

                    <div className="lp-case__ed-row">
                      <span className="lp-case__ed-key">Framing</span>
                      <div className="lp-case__ed-segs">
                        <span className="lp-case__ed-seg is-on">Crop 1:1</span>
                        <span className="lp-case__ed-seg">Fit + Blur</span>
                      </div>
                    </div>

                    <div className="lp-case__ed-row">
                      <span className="lp-case__ed-key">Aspect Ratio</span>
                      <div className="lp-case__ed-segs">
                        <span className="lp-case__ed-seg">9:16</span>
                        <span className="lp-case__ed-seg is-on">1:1</span>
                        <span className="lp-case__ed-seg">16:9</span>
                      </div>
                    </div>

                    <div className="lp-case__ed-row">
                      <span className="lp-case__ed-key">Tracking</span>
                      <div className="lp-case__ed-segs">
                        <span className="lp-case__ed-seg">Speaker</span>
                        <span className="lp-case__ed-seg is-on is-pro-hl">
                          Moving Subject (Pro)
                        </span>
                        <span className="lp-case__ed-seg">Manual</span>
                      </div>
                    </div>

                    <div className="lp-case__ed-row">
                      <span className="lp-case__ed-key">Caption Style</span>
                      <span className="lp-case__ed-select">Karaoke Lime ▾</span>
                    </div>

                    <div className="lp-case__ed-row">
                      <span className="lp-case__ed-key">Export Quality</span>
                      <div className="lp-case__ed-segs">
                        <span className="lp-case__ed-seg">720P</span>
                        <span className="lp-case__ed-seg">1080P</span>
                        <span className="lp-case__ed-seg is-on is-pro-hl">
                          4K
                        </span>
                      </div>
                    </div>

                    <p className="lp-case__ed-note">
                      Watermark-free · Commercial rights
                    </p>
                  </div>
                </div>
              </figure>

              {/* Floating Pop-Out Pro Callout Pills */}
              <div className="lp-case__popouts" aria-hidden="true">
                <span className="lp-case__pop lp-case__pop--tl">
                  <i className="lp-case__pop-dot" />
                  Moving Subject (Pro)
                </span>
                <span className="lp-case__pop lp-case__pop--br">
                  <b className="lp-case__pop-tag">4K</b>
                  4K Pro Export
                </span>
                <span className="lp-case__pop lp-case__pop--bl">
                  <i className="lp-case__pop-dot is-coral" />
                  Brand Kit · No Watermark
                </span>
              </div>
            </div>
            <dl className="lp-case__meta">
              <dt>Tracking</dt>
              <dd>Moving-subject path</dd>
              <dt>Brand Kit</dt>
              <dd>Logo + caption preset</dd>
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
        <section className="lp-loop" id="how-it-works">
          <p className="lp-script">( Inside ClipStack )</p>
          <span className="lp-loop__ghost" aria-hidden="true">
            Clip Loop
          </span>
          <div className="lp-loop__grid">
            <div className="lp-loop__frame">
              <div className="lp-loop__bar">
                <span>clipstack / studio</span>
                <em>
                  <i className="lp-dot" /> Tracking active
                </em>
              </div>
              <div className="lp-loop__img lp-img-ridge" />
            </div>
            <div className="lp-loop__copy">
              <h2 className="lp-h2 lp-h2--left">From raw video to ready clips</h2>
              <p>
                Edit fast on a lightweight preview, while your full-quality
                original stays safe. Every trim is applied to the original at
                export, so your clips keep full quality. Re-edits and re-exports
                cost 0 credits.
              </p>
              <ol className="lp-steps">
                <li>
                  <span>
                    <strong>Upload your video.</strong> Drop in a file, or paste
                    a Drive or Dropbox link on Starter and Pro.
                  </span>
                  <small>Step 01</small>
                </li>
                <li>
                  <span>
                    <strong>Get clean cuts.</strong> ClipStack finds the best
                    moments and snaps each clip to the end of a sentence.
                  </span>
                  <small>Step 02</small>
                </li>
                <li>
                  <span>
                    <strong>Fine-tune.</strong> Drag the Start and End handles
                    on the transcript. Speaker tracking keeps the right person
                    in frame.
                  </span>
                  <small>Step 03</small>
                </li>
                <li>
                  <span>
                    <strong>Export.</strong> Download watermark-free MP4s with
                    captions (SRT included).
                  </span>
                  <small>Step 04</small>
                </li>
              </ol>
            </div>
          </div>
        </section>

        {/* HANDOFF */}
        <section className="lp-handoff">
          <p className="lp-script">( What you get )</p>
          <h2 className="lp-h2">Ready to publish, on every plan</h2>
          <ul className="lp-rows">
            <li className="lp-rows__head" aria-hidden="true">
              <span />
              <span />
              <div className="lp-rows__plans">
                <span>Free</span>
                <span>Starter</span>
                <span>Pro</span>
              </div>
            </li>
            {[
              {
                name: "Clean cuts",
                description:
                  "Clips end where sentences end. Drag transcript handles to fine-tune.",
                free: true,
                starter: true,
                pro: true,
              },
              {
                name: "Auto reframing",
                description:
                  "Vertical 9:16 clips that follow the speaker. Starter adds square and widescreen.",
                free: true,
                freeTitle: "Included (9:16)",
                starter: true,
                pro: true,
              },
              {
                name: "Moving-subject tracking",
                description:
                  "Keeps a moving subject in frame, up to 4K export.",
                free: hasPlanFeature("free", "moving_subject_tracking"),
                starter: hasPlanFeature("starter", "moving_subject_tracking"),
                pro: hasPlanFeature("pro", "moving_subject_tracking"),
              },
              {
                name: "Brand Kits",
                description:
                  "Add your logo, fonts and caption styles to every clip.",
                free: hasPlanFeature("free", "brand_kits"),
                starter: hasPlanFeature("starter", "brand_kits"),
                pro: hasPlanFeature("pro", "brand_kits"),
              },
              {
                name: "Titles and hashtags",
                description:
                  "Get a suggested title, description and hashtags for each clip.",
                free: hasPlanFeature("free", "packaging_tool"),
                starter: hasPlanFeature("starter", "packaging_tool"),
                pro: hasPlanFeature("pro", "packaging_tool"),
              },
              {
                name: "Team workspace",
                description:
                  "Share projects and credits. Set roles and invite teammates.",
                free: hasPlanFeature("free", "team_workspace"),
                starter: hasPlanFeature("starter", "team_workspace"),
                pro: hasPlanFeature("pro", "team_workspace"),
              },
            ].map((row) => {
              const availability = [
                {
                  label: "Free",
                  included: row.free,
                  title: "freeTitle" in row ? row.freeTitle : undefined,
                },
                { label: "Starter", included: row.starter },
                { label: "Pro", included: row.pro },
              ];
              return (
                <li key={row.name}>
                  <small>{row.name}</small>
                  <strong>{row.description}</strong>
                  <div className="lp-rows__plans">
                    {availability.map((plan) => (
                      <span key={plan.label} className="lp-rows__plan">
                        <span className="lp-rows__plan-label">
                          {plan.label}
                        </span>
                        {plan.included ? (
                          <span
                            className="lp-rows__yes"
                            aria-label={
                              plan.title
                                ? `${plan.label}: ${plan.title}`
                                : `Included on ${plan.label}`
                            }
                            title={plan.title}
                          >
                            ✓
                          </span>
                        ) : (
                          <span
                            className="lp-rows__no"
                            aria-label={`Not included on ${plan.label}`}
                          >
                            —
                          </span>
                        )}
                      </span>
                    ))}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>

        {/* PRICING */}
        <section className="lp-pricing" id="pricing">
          <p className="lp-script">( Pricing )</p>
          <h2 className="lp-h2">
            Simple pricing.
            <br />
            Pay by the minute of video you upload.
          </h2>
          <p className="lp-pricing__sub">
            1 credit = 1 minute of source video. Charged once per project.
            Re-edits and re-exports are free.
          </p>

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
              listLead?: string;
              footLabel: string;
              footValue: string;
              features: Array<{ label: string; included: boolean }>;
            }> = [
              {
                key: "free",
                dark: false,
                popular: false,
                desc: "Try it on real footage. No watermark, 720p, personal use.",
                footLabel: "Use Rights",
                footValue: PLAN_CONFIG.free.commercialUse
                  ? "Commercial"
                  : "Personal only",
                features: [
                  {
                    label: `${PLAN_CONFIG.free.monthlyCredits} credits/month (about ${PLAN_CONFIG.free.monthlyCredits} minutes of source video)`,
                    included: true,
                  },
                  {
                    label: `Up to ${PLAN_CONFIG.free.maxExportResolution.toUpperCase()} export, no watermark`,
                    included: true,
                  },
                  {
                    label: `${PLAN_CONFIG.free.baseSeats} workspace seat · Personal use`,
                    included: true,
                  },
                  {
                    label: "Video upload, AI highlights & captions",
                    included: true,
                  },
                  {
                    label: "Auto 9:16 speaker tracking",
                    included: true,
                  },
                ],
              },
              {
                key: "starter",
                dark: false,
                popular: true,
                desc: `Everything to publish professionally. Paste links, ${PLAN_CONFIG.starter.maxExportResolution.toUpperCase()}, commercial use, Brand Kits, ${PLAN_CONFIG.starter.baseSeats} seats.`,
                listLead: "Everything in Free, plus:",
                footLabel: "Best For",
                footValue: "Creators & duos",
                features: [
                  {
                    label: `${PLAN_CONFIG.starter.monthlyCredits} shared credits/month (about ${PLAN_CONFIG.starter.monthlyCredits} minutes)`,
                    included: true,
                  },
                  {
                    label: `${PLAN_CONFIG.starter.baseSeats} seats · Team workspace`,
                    included: true,
                  },
                  {
                    label: `Up to ${PLAN_CONFIG.starter.maxExportResolution.toUpperCase()} export + ${extraRatios} ratios`,
                    included: true,
                  },
                  {
                    label: "Paste Drive & Dropbox links",
                    included: hasPlanFeature("starter", "link_import"),
                  },
                  {
                    label: "Commercial use, Brand Kits & AI packaging",
                    included: true,
                  },
                ],
              },
              {
                key: "pro",
                dark: true,
                popular: false,
                desc: `Everything in Starter, plus ${PLAN_CONFIG.pro.maxExportResolution.toUpperCase()} export and moving-subject tracking. ${PLAN_CONFIG.pro.baseSeats} seats.`,
                listLead: "Everything in Starter, plus:",
                footLabel: "Best For",
                footValue: "Studios & teams",
                features: [
                  {
                    label: `${PLAN_CONFIG.pro.monthlyCredits} shared credits/month (about ${PLAN_CONFIG.pro.monthlyCredits} minutes)`,
                    included: true,
                  },
                  {
                    label: `${PLAN_CONFIG.pro.baseSeats} seats · Shared team workspace`,
                    included: true,
                  },
                  {
                    label: `Up to ${PLAN_CONFIG.pro.maxExportResolution.toUpperCase()} export`,
                    included: true,
                  },
                  {
                    label: "Moving-subject tracking",
                    included: true,
                  },
                ],
              },
            ];

            const comparisonRows: Array<{
              label: string;
              free: string | boolean;
              starter: string | boolean;
              pro: string | boolean;
            }> = [
              {
                label: "Monthly credits",
                free: `${PLAN_CONFIG.free.monthlyCredits} (~${PLAN_CONFIG.free.monthlyCredits} min)`,
                starter: `${PLAN_CONFIG.starter.monthlyCredits} shared`,
                pro: `${PLAN_CONFIG.pro.monthlyCredits} shared`,
              },
              {
                label: "Workspace seats",
                free: `${PLAN_CONFIG.free.baseSeats}`,
                starter: `${PLAN_CONFIG.starter.baseSeats} (+$${EXTRA_SEAT_CONFIG.priceUsd}/mo)`,
                pro: `${PLAN_CONFIG.pro.baseSeats} (+$${EXTRA_SEAT_CONFIG.priceUsd}/mo)`,
              },
              {
                label: "Max export resolution",
                free: PLAN_CONFIG.free.maxExportResolution.toUpperCase(),
                starter: PLAN_CONFIG.starter.maxExportResolution.toUpperCase(),
                pro: PLAN_CONFIG.pro.maxExportResolution.toUpperCase(),
              },
              {
                label: "Watermark-free exports",
                free: !PLAN_CONFIG.free.watermark,
                starter: !PLAN_CONFIG.starter.watermark,
                pro: !PLAN_CONFIG.pro.watermark,
              },
              {
                label: "Video upload + Whisper captions",
                free: true,
                starter: true,
                pro: true,
              },
              {
                label: "Paste-link import (Direct, Drive, Dropbox)",
                free: hasPlanFeature("free", "link_import"),
                starter: hasPlanFeature("starter", "link_import"),
                pro: hasPlanFeature("pro", "link_import"),
              },
              {
                label: "AI highlights & clean clip boundaries",
                free: true,
                starter: true,
                pro: true,
              },
              {
                label: "Auto 9:16 speaker tracking",
                free: true,
                starter: true,
                pro: true,
              },
              {
                label: `Extra aspect ratios (${extraRatios})`,
                free: PLAN_CONFIG.free.allowedAspectRatios.length > 1,
                starter: PLAN_CONFIG.starter.allowedAspectRatios.length > 1,
                pro: PLAN_CONFIG.pro.allowedAspectRatios.length > 1,
              },
              {
                label: "Moving-subject tracking",
                free: hasPlanFeature("free", "moving_subject_tracking"),
                starter: hasPlanFeature("starter", "moving_subject_tracking"),
                pro: hasPlanFeature("pro", "moving_subject_tracking"),
              },
              {
                label: "Animated captions & timeline editor",
                free: true,
                starter: true,
                pro: true,
              },
              {
                label: "Source media retention",
                free: `${PLAN_CONFIG.free.mediaRetentionDays} days`,
                starter:
                  PLAN_CONFIG.starter.mediaRetentionDays === null
                    ? "Unlimited"
                    : `${PLAN_CONFIG.starter.mediaRetentionDays} days`,
                pro:
                  PLAN_CONFIG.pro.mediaRetentionDays === null
                    ? "Unlimited"
                    : `${PLAN_CONFIG.pro.mediaRetentionDays} days`,
              },
              {
                label: "Commercial use rights",
                free: PLAN_CONFIG.free.commercialUse,
                starter: PLAN_CONFIG.starter.commercialUse,
                pro: PLAN_CONFIG.pro.commercialUse,
              },
              {
                label: "Virality score & AI packaging",
                free: hasPlanFeature("free", "packaging_tool"),
                starter: hasPlanFeature("starter", "packaging_tool"),
                pro: hasPlanFeature("pro", "packaging_tool"),
              },
              {
                label: "Team workspace & Brand Kits",
                free: hasPlanFeature("free", "brand_kits"),
                starter: hasPlanFeature("starter", "brand_kits"),
                pro: hasPlanFeature("pro", "brand_kits"),
              },
            ];

            const renderCell = (val: string | boolean) => {
              if (typeof val === "boolean") {
                return val ? (
                  <span className="lp-compare__yes" aria-label="Included">
                    ✓
                  </span>
                ) : (
                  <span className="lp-compare__no" aria-label="Not included">
                    —
                  </span>
                );
              }
              return val;
            };

            return (
              <>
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
                          {card.listLead && (
                            <p
                              className={`mt-4 text-xs font-semibold ${
                                card.dark ? "text-white/90" : "text-[#111111]"
                              }`}
                            >
                              {card.listLead}
                            </p>
                          )}
                          <ul className="lp-ticks">
                            {card.features
                              .filter((feat) => feat.included)
                              .map((feat) => (
                                <li key={feat.label}>{feat.label}</li>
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
                            {card.key === "free"
                              ? `${primaryUploadCta} →`
                              : "Subscribe →"}
                          </Link>
                        </div>
                      </article>
                    );
                  })}
                </div>

                <div className="mt-7 text-center">
                  <button
                    type="button"
                    aria-expanded={showAllFeatures}
                    onClick={() => setShowAllFeatures((v) => !v)}
                    className="lp-pricing__toggle"
                  >
                    {showAllFeatures
                      ? "Hide full feature list ↑"
                      : "Compare all features ↓"}
                  </button>
                </div>

                {showAllFeatures && (
                  <div className="lp-compare">
                    <table>
                      <thead>
                        <tr>
                          <th>Feature</th>
                          <th>Free</th>
                          <th className="is-popular">Starter</th>
                          <th>Pro</th>
                        </tr>
                      </thead>
                      <tbody>
                        {comparisonRows.map((row) => (
                          <tr key={row.label}>
                            <td>{row.label}</td>
                            <td>{renderCell(row.free)}</td>
                            <td className="is-popular">
                              {renderCell(row.starter)}
                            </td>
                            <td>{renderCell(row.pro)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            );
          })()}

          <p className="mt-5 text-center text-xs text-[#6f6f6d]">
            Extra seat: +${EXTRA_SEAT_CONFIG.priceUsd}/month, includes +
            {EXTRA_SEAT_CONFIG.monthlyCredits} credits.
          </p>
        </section>

        {/* CTA */}
        <section className="lp-cta" id="cta">
          <div>
            <h2>Turn long video into ready clips.</h2>
            <p>
              Upload an MP4 and get clean cuts, reframing and captions without
              opening an editor. On Starter and Pro, you can also paste a Drive
              or Dropbox link.
            </p>
          </div>
          <form className="lp-cta__form" onSubmit={handleQuickLaunch}>
            <div
              role="button"
              tabIndex={0}
              onClick={() => ctaFileInputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  ctaFileInputRef.current?.click();
                }
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setCtaDragging(true);
              }}
              onDragLeave={() => setCtaDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setCtaDragging(false);
                const dropped = e.dataTransfer.files?.[0];
                if (dropped) setCtaFile(dropped);
              }}
              className={`lp-cta__dropzone ${ctaDragging ? "is-dragging" : ""}`}
            >
              <input
                ref={ctaFileInputRef}
                type="file"
                accept="video/mp4,video/quicktime,video/x-matroska,video/webm,.mp4,.mov,.mkv,.webm"
                className="hidden"
                onChange={(e) => setCtaFile(e.target.files?.[0] ?? null)}
              />
              {ctaFile ? (
                <div className="flex items-center justify-between gap-3 text-left">
                  <div className="min-w-0">
                    <span className="block truncate text-xs font-semibold text-white">
                      {ctaFile.name}
                    </span>
                    <span className="block text-[11px] text-white/60">
                      {formatBytes(ctaFile.size)}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setCtaFile(null);
                      if (ctaFileInputRef.current) {
                        ctaFileInputRef.current.value = "";
                      }
                    }}
                    className="shrink-0 rounded-full border border-white/25 px-2.5 py-1 text-[10px] font-medium text-white/85 transition hover:border-white/50 hover:text-white"
                  >
                    Remove
                  </button>
                </div>
              ) : (
                <>
                  <span className="block text-xs font-medium text-white/90">
                    Drag a video here, or click to browse
                  </span>
                  <span className="mt-1 block text-[10px] text-white/50">
                    MP4, MOV, MKV, or WebM
                  </span>
                </>
              )}
            </div>
            <button
              className="lp-btn lp-btn--white w-full justify-center"
              type="submit"
            >
              {primaryUploadCta} →
            </button>
            <span className="block text-center text-[11px] text-white/65">
              Free plan. No watermark. No card required.
            </span>
            <label>
              Or paste a Drive/Dropbox link (Starter &amp; Pro)
              <input
                type="url"
                value={quickUrl}
                onChange={(e) => setQuickUrl(e.target.value)}
                placeholder="https://drive.google.com/file/d/... or https://.../video.mp4"
              />
            </label>
          </form>
        </section>
      </main>

      {/* FOOTER */}
      <footer className="lp-footer">
        <div className="lp-footer__inner">
          <div className="lp-footer__brand">
            <LogoMark
              href="#top"
              variant="dark"
              heightClass="h-[26px] sm:h-[30px]"
              className="lp-logo lp-logo--footer"
            />
            <p className="lp-footer__tagline">
              Turn long videos into clips ready to post.
            </p>
          </div>
          <div className="lp-footer__cols">
            <div>
              <h4>Product</h4>
              <a href="#gallery">Examples</a>
              <a href="#how-it-works">How it works</a>
              <a href="#pricing">Pricing</a>
              <Link href="/dashboard">Upload a video</Link>
            </div>
            <div>
              <h4>Account</h4>
              <Link href="/dashboard">Dashboard</Link>
              <Link href="/settings">Brand Kit</Link>
              <Link href="/team">Team workspace</Link>
              <Link href="/login">Log in</Link>
            </div>
            <div>
              <h4>Legal</h4>
              <Link href="/terms">Terms of Use</Link>
              <Link href="/report">Report content</Link>
            </div>
            <div>
              <h4>Contact</h4>
              <button
                type="button"
                className="lp-footer__link-btn"
                onClick={() => setContactOpen(true)}
              >
                Message founder
              </button>
              <a href={`mailto:${FOUNDER_CONTACT_EMAIL}`}>
                {FOUNDER_CONTACT_EMAIL}
              </a>
            </div>
          </div>
          <div className="lp-footer__bar">
            <span>
              © {new Date().getFullYear()} ClipStack. All rights reserved.
            </span>
            <a href="#top">Back to top ↑</a>
          </div>
        </div>
        <div className="lp-footer__word" aria-hidden="true">
          ClipStack
        </div>
      </footer>

      <FounderMessageModal
        open={contactOpen}
        onClose={() => setContactOpen(false)}
        sourcePage="landing"
      />
    </div>
  );
}
