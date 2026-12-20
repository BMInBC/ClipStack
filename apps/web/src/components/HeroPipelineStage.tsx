"use client";

import { useEffect, useRef, useState } from "react";
import { Icon } from "@iconify/react";
import gsap from "gsap";

/**
 * Drop your real video file paths (e.g. "/demo/raw.mp4") into any `videoSrc`
 * field below once you're ready to replace the placeholder cards.
 */
const INPUT_VIDEO_SLOT = {
  filename: "STUDIO.MP4",
  meta: "14:30 • 16:9 Raw",
  videoSrc: null as string | null,
};

const SINGLE_CLIP_SLOTS: Array<{
  id: string;
  label: string;
  title: string;
  duration: string;
  caption: string;
  gradient: string;
  videoSrc: string | null;
}> = [
  {
    id: "single-1",
    label: "Single",
    title: "The Core Insight",
    duration: "28s",
    caption: "focus on what",
    gradient: "linear-gradient(155deg, #4b5d73 0%, #24303d 55%, #16181f 100%)",
    videoSrc: null,
  },
  {
    id: "single-2",
    label: "Single",
    title: "Sharp Hook Moment",
    duration: "34s",
    caption: "most people miss",
    gradient: "linear-gradient(155deg, #9d5b3e 0%, #4b2620 55%, #1b1214 100%)",
    videoSrc: null,
  },
  {
    id: "single-3",
    label: "Single",
    title: "Full Takeaway",
    duration: "41s",
    caption: "here's the shift",
    gradient: "linear-gradient(155deg, #4d6b52 0%, #233827 55%, #121a16 100%)",
    videoSrc: null,
  },
];

const REMIX_CLIP_SLOTS: Array<{
  id: string;
  label: string;
  title: string;
  cuts: number;
  caption: string;
  gradient: string;
  videoSrc: string | null;
}> = [
  {
    id: "remix-1",
    label: "Remix",
    title: "Best Highlights",
    cuts: 3,
    caption: "three key lessons",
    gradient: "linear-gradient(155deg, #c9523f 0%, #5a2120 55%, #190f13 100%)",
    videoSrc: null,
  },
  {
    id: "remix-2",
    label: "Remix",
    title: "Hook + Payoff",
    cuts: 4,
    caption: "stop doing this",
    gradient: "linear-gradient(155deg, #695485 0%, #2d2342 55%, #14101d 100%)",
    videoSrc: null,
  },
  {
    id: "remix-3",
    label: "Remix",
    title: "Story Supercut",
    cuts: 3,
    caption: "the turning point",
    gradient: "linear-gradient(155deg, #b87c4b 0%, #4e3120 55%, #1b1210 100%)",
    videoSrc: null,
  },
];

const WAVE_BARS = [30, 58, 92, 46, 80, 64, 38, 86, 52, 74, 42, 66];

export function HeroPipelineStage() {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const lastPhaseRef = useRef<1 | 2 | 3>(1);

  const [phase, setPhase] = useState<1 | 2 | 3>(1);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    const mm = gsap.matchMedia();

    const buildTimeline = (isDesktop: boolean) => {
      const ctx = gsap.context(() => {
        const setPhaseIfChanged = (next: 1 | 2 | 3) => {
          if (lastPhaseRef.current !== next) {
            lastPhaseRef.current = next;
            setPhase(next);
          }
        };

        const tl = gsap.timeline({
          repeat: -1,
          repeatDelay: 0.2,
          onUpdate: () => {
            const t = tl.time();
            if (t < 1.1) setPhaseIfChanged(1);
            else if (t < 2.6) setPhaseIfChanged(2);
            else setPhaseIfChanged(3);
          },
        });

        // Initial hidden states
        gsap.set(".mg-input-active", {
          opacity: 0,
          x: isDesktop ? -34 : 0,
          y: isDesktop ? 0 : -22,
          scale: 0.94,
          clipPath: "inset(0% 0% 0% 0%)",
        });
        gsap.set(".mg-input-ghost", { opacity: 0, scale: 0.96 });
        gsap.set(".mg-beam-flare", { opacity: 0, scaleX: 1, scaleY: 1 });
        gsap.set(".mg-shockwave", { opacity: 0, scale: 0.45 });
        gsap.set(".mg-bucket-single", {
          opacity: 0,
          x: isDesktop ? -58 : 0,
          y: isDesktop ? 28 : -18,
          scale: 0.88,
        });
        gsap.set(".mg-bucket-remix", {
          opacity: 0,
          x: isDesktop ? -58 : 0,
          y: isDesktop ? -28 : -18,
          scale: 0.88,
        });
        gsap.set(".mg-single-card", { opacity: 0, x: -16, scale: 0.84 });
        gsap.set(".mg-remix-card", { opacity: 0, x: -16, scale: 0.84 });

        // ACT 1 (0.0s - 1.1s): Original video enters on the left
        tl.to(".mg-input-active", {
          opacity: 1,
          x: 0,
          y: 0,
          scale: 1,
          duration: 0.6,
          ease: "power3.out",
        }).to(
          ".mg-input-active",
          {
            scale: 1.02,
            duration: 0.3,
            ease: "power1.inOut",
          },
          0.7,
        );

        // ACT 2 (1.1s - 2.1s): Original glides across the glowing cut line and slices through,
        // then holds ~0.5s beat (2.1s - 2.6s) before the output clips appear.
        tl.to(
          ".mg-input-active",
          isDesktop
            ? {
                x: "112%",
                clipPath: "inset(0% 100% 0% 0%)",
                opacity: 0.25,
                scale: 0.96,
                duration: 0.98,
                ease: "power2.inOut",
              }
            : {
                y: 88,
                clipPath: "inset(0% 0% 100% 0%)",
                opacity: 0.25,
                scale: 0.94,
                duration: 0.9,
                ease: "power2.inOut",
              },
          1.1,
        )
          .to(
            ".mg-beam-flare",
            {
              opacity: 1,
              scaleX: isDesktop ? 2.6 : 1,
              scaleY: isDesktop ? 1 : 2.6,
              duration: 0.35,
              ease: "power2.out",
            },
            1.4,
          )
          .to(
            ".mg-shockwave",
            {
              opacity: 0.85,
              scale: 2.35,
              duration: 0.65,
              ease: "power2.out",
            },
            1.48,
          )
          .to(
            ".mg-shockwave",
            {
              opacity: 0,
              duration: 0.25,
            },
            1.9,
          )
          .to(
            ".mg-input-active",
            {
              opacity: 0,
              duration: 0.1,
            },
            2.02,
          )
          // Pulse glow through the 0.5s anticipation pause (2.1s - 2.6s)
          .to(
            ".mg-beam-flare",
            {
              opacity: 0.65,
              scaleX: isDesktop ? 1.4 : 1,
              scaleY: isDesktop ? 1 : 1.4,
              duration: 0.5,
              ease: "sine.inOut",
            },
            2.1,
          );

        // ACT 3 (2.6s - 5.6s): Output rows appear, holding for ~3s total
        tl.to(
            ".mg-bucket-single",
            {
              opacity: 1,
              x: 0,
              y: 0,
              scale: 1,
              duration: 0.48,
              ease: "power3.out",
            },
            2.6,
          )
          .to(
            ".mg-bucket-remix",
            {
              opacity: 1,
              x: 0,
              y: 0,
              scale: 1,
              duration: 0.48,
              ease: "power3.out",
            },
            2.68,
          )
          .to(
            ".mg-single-card",
            {
              opacity: 1,
              x: 0,
              scale: 1,
              duration: 0.4,
              stagger: 0.08,
              ease: "back.out(1.45)",
            },
            2.78,
          )
          .to(
            ".mg-remix-card",
            {
              opacity: 1,
              x: 0,
              scale: 1,
              duration: 0.4,
              stagger: 0.08,
              ease: "back.out(1.45)",
            },
            2.88,
          )
          .to(
            ".mg-input-ghost",
            {
              opacity: 0.85,
              scale: 1,
              duration: 0.42,
              ease: "power2.out",
            },
            2.95,
          )
          .to(
            ".mg-beam-flare",
            {
              opacity: 0.35,
              scaleX: 1,
              scaleY: 1,
              duration: 0.4,
              ease: "power2.out",
            },
            2.9,
          );

        // ACT 4 (5.6s - 6.05s): Clean exit ~3s after the split output appears
        tl.to(
          [".mg-single-card", ".mg-remix-card"],
          {
            opacity: 0,
            x: 16,
            duration: 0.35,
            stagger: 0.025,
            ease: "power2.in",
          },
          5.6,
        )
          .to(
            [".mg-bucket-single", ".mg-bucket-remix"],
            {
              opacity: 0,
              x: 14,
              duration: 0.35,
              ease: "power2.in",
            },
            5.7,
          )
          .to(
            [".mg-input-ghost", ".mg-beam-flare"],
            {
              opacity: 0,
              duration: 0.32,
              ease: "power2.in",
            },
            5.7,
          );
      }, root);

      return () => {
        ctx.revert();
      };
    };

    mm.add("(min-width: 768px)", () => buildTimeline(true));
    mm.add("(max-width: 767px)", () => buildTimeline(false));

    return () => {
      mm.revert();
    };
  }, []);

  return (
    <div ref={rootRef} className="lp-mg">
      {/* Top Motion HUD (Phase Pills Only) */}
      <div className="lp-mg__hud">
        <div className="lp-mg__phases">
          {[
            { id: 1 as const, label: "01 Original" },
            { id: 2 as const, label: "02 Cut Line" },
            { id: 3 as const, label: "03 Split Output" },
          ].map((item) => (
            <span
              key={item.id}
              className={`lp-mg__phase ${phase === item.id ? "is-active" : ""}`}
            >
              {item.label}
            </span>
          ))}
        </div>
      </div>

      {/* Main Animated Canvas */}
      <div className="lp-mg__canvas">
        {/* LEFT COLUMN: Input Stage (ghost reference + travelling active card) */}
        <div className="lp-mg__left">
          <div className="lp-mg__eyebrow">
            <span className="lp-mg__tag">INPUT</span>
            <span>Original Video</span>
          </div>

          <div className="lp-mg__input-track">
            {/* Calm reference card that fades back in during hold */}
            <figure className="lp-mg__raw mg-input-ghost" aria-hidden="true">
              <div className="lp-mg__raw-media">
                <div className="lp-mg__raw-center">
                  <span className="lp-mg__play lp-mg__play--sm">
                    <Icon icon="solar:play-bold" className="ml-0.5 h-4 w-4" />
                  </span>
                  <div className="lp-mg__wave">
                    {WAVE_BARS.map((h, i) => (
                      <i
                        key={i}
                        style={{ height: `${h}%`, animationDelay: `${i * 0.09}s` }}
                      />
                    ))}
                  </div>
                </div>
                <div className="lp-mg__timeline">
                  <span className="lp-mg__seg" style={{ left: "6%", width: "16%" }} />
                  <span className="lp-mg__seg lp-mg__seg--alt" style={{ left: "28%", width: "18%" }} />
                  <span className="lp-mg__seg" style={{ left: "53%", width: "14%" }} />
                  <span className="lp-mg__seg lp-mg__seg--alt" style={{ left: "73%", width: "20%" }} />
                </div>
              </div>
              <figcaption className="lp-mg__raw-cap">
                <span className="lp-mg__filename">{INPUT_VIDEO_SLOT.filename}</span>
                <span className="lp-mg__raw-meta">Source</span>
              </figcaption>
            </figure>

            {/* Primary travelling card that glides across & slices through the cut line */}
            <figure className="lp-mg__raw lp-mg__raw--active mg-input-active">
              <div className="lp-mg__raw-media">
                {INPUT_VIDEO_SLOT.videoSrc ? (
                  <video
                    src={INPUT_VIDEO_SLOT.videoSrc}
                    autoPlay
                    loop
                    muted
                    playsInline
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <>
                    <div className="lp-mg__raw-glow" />
                    <div className="lp-mg__raw-center">
                      <span className="lp-mg__play">
                        <Icon icon="solar:play-bold" className="ml-0.5 h-5 w-5" />
                      </span>
                      <div className="lp-mg__wave" aria-hidden="true">
                        {WAVE_BARS.map((h, i) => (
                          <i
                            key={i}
                            style={{
                              height: `${h}%`,
                              animationDelay: `${i * 0.09}s`,
                            }}
                          />
                        ))}
                      </div>
                    </div>
                    <div className="lp-mg__timeline" aria-hidden="true">
                      <span className="lp-mg__seg" style={{ left: "6%", width: "16%" }} />
                      <span className="lp-mg__seg lp-mg__seg--alt" style={{ left: "28%", width: "18%" }} />
                      <span className="lp-mg__seg" style={{ left: "53%", width: "14%" }} />
                      <span className="lp-mg__seg lp-mg__seg--alt" style={{ left: "73%", width: "20%" }} />
                      <i className="lp-mg__playhead" />
                    </div>
                  </>
                )}
              </div>
              <figcaption className="lp-mg__raw-cap">
                <span className="lp-mg__filename">{INPUT_VIDEO_SLOT.filename}</span>
                <span className="lp-mg__raw-meta">{INPUT_VIDEO_SLOT.meta}</span>
              </figcaption>
            </figure>
          </div>
        </div>

        {/* CENTER: Clean Glowing Cut Line */}
        <div className="lp-mg__bridge" aria-hidden="true">
          <div className="lp-mg__line">
            <i className="lp-mg__line-flare mg-beam-flare" />
          </div>

          <span className="lp-mg__shockwave mg-shockwave" />
        </div>

        {/* RIGHT COLUMN: Buckled Output Rows */}
        <div className="lp-mg__right">
          <div className="lp-mg__eyebrow">
            <span className="lp-mg__tag lp-mg__tag--coral">OUTPUT</span>
            <span>Split Into Clips</span>
          </div>

          {/* Top Bucket: Single Clips */}
          <div className="lp-mg__bucket mg-bucket-single">
            <div className="lp-mg__bucket-head">
              <span className="lp-mg__bucket-title">
                <Icon icon="solar:scissors-linear" className="h-3.5 w-3.5" />
                Single Clips
              </span>
              <span className="lp-mg__bucket-count">
                {SINGLE_CLIP_SLOTS.length} standalone · 9:16
              </span>
            </div>

            <div className="lp-mg__row">
              {SINGLE_CLIP_SLOTS.map((clip) => (
                <div key={clip.id} className="lp-mg__card mg-single-card">
                  <div
                    className="lp-mg__card-media"
                    style={{ background: clip.gradient }}
                  >
                    {clip.videoSrc ? (
                      <video
                        src={clip.videoSrc}
                        autoPlay
                        loop
                        muted
                        playsInline
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <>
                        <span className="lp-mg__badge">{clip.label}</span>
                        <span className="lp-mg__dur">{clip.duration}</span>
                        <span className="lp-mg__caption">{clip.caption}</span>
                      </>
                    )}
                  </div>
                  <p className="lp-mg__card-title">{clip.title}</p>
                </div>
              ))}
            </div>
          </div>

          {/* Bottom Bucket: Remix Stitches */}
          <div className="lp-mg__bucket lp-mg__bucket--remix mg-bucket-remix">
            <div className="lp-mg__bucket-head">
              <span className="lp-mg__bucket-title">
                <Icon icon="solar:magic-stick-3-linear" className="h-3.5 w-3.5" />
                Remix Stitches
              </span>
              <span className="lp-mg__bucket-count">
                {REMIX_CLIP_SLOTS.length} multi-cut · 9:16
              </span>
            </div>

            <div className="lp-mg__row">
              {REMIX_CLIP_SLOTS.map((clip) => (
                <div
                  key={clip.id}
                  className="lp-mg__card lp-mg__card--remix mg-remix-card"
                >
                  <div
                    className="lp-mg__card-media"
                    style={{ background: clip.gradient }}
                  >
                    {clip.videoSrc ? (
                      <video
                        src={clip.videoSrc}
                        autoPlay
                        loop
                        muted
                        playsInline
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <>
                        <div className="lp-mg__stitch-bar" aria-hidden="true">
                          {Array.from({ length: clip.cuts }).map((_, cIdx) => (
                            <i key={cIdx} />
                          ))}
                        </div>
                        <span className="lp-mg__badge lp-mg__badge--remix">
                          {clip.label}
                        </span>
                        <span className="lp-mg__dur">{clip.cuts} cuts</span>
                        <span className="lp-mg__caption">{clip.caption}</span>
                      </>
                    )}
                  </div>
                  <p className="lp-mg__card-title">{clip.title}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
