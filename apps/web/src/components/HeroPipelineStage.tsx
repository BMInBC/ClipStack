"use client";

import { useEffect, useRef, useState } from "react";
import { Icon } from "@iconify/react";
import gsap from "gsap";

interface SingleClipSlot {
  id: string;
  label: string;
  title: string;
  duration: string;
  caption: string;
  gradient: string;
  videoSrc: string;
}

interface RemixClipSlot {
  id: string;
  label: string;
  title: string;
  cuts: number;
  caption: string;
  gradient: string;
  videoSrc: string;
}

interface HeroScene {
  id: string;
  input: {
    filename: string;
    meta: string;
    videoSrc: string;
  };
  singles: [SingleClipSlot, SingleClipSlot, SingleClipSlot];
  remixes: [RemixClipSlot, RemixClipSlot, RemixClipSlot];
}

const HERO_SCENES: HeroScene[] = [
  {
    id: "studio",
    input: {
      filename: "STUDIO.MP4",
      meta: "16:9 Raw",
      videoSrc: "/hero/source-raw.mp4",
    },
    singles: [
      {
        id: "single-1",
        label: "Single",
        title: "Why Podcasts Stall Early",
        duration: "28s",
        caption: "after episode seven",
        gradient:
          "linear-gradient(155deg, #4b5d73 0%, #24303d 55%, #16181f 100%)",
        videoSrc: "/hero/single-1.mp4",
      },
      {
        id: "single-2",
        label: "Single",
        title: "Cut Dead Air, Keep the Hook",
        duration: "34s",
        caption: "in the first three",
        gradient:
          "linear-gradient(155deg, #9d5b3e 0%, #4b2620 55%, #1b1214 100%)",
        videoSrc: "/hero/single-2.mp4",
      },
      {
        id: "single-3",
        label: "Single",
        title: "One Talk, Five Clips",
        duration: "41s",
        caption: "one hour becomes five",
        gradient:
          "linear-gradient(155deg, #4d6b52 0%, #233827 55%, #121a16 100%)",
        videoSrc: "/hero/single-3.mp4",
      },
    ],
    remixes: [
      {
        id: "remix-1",
        label: "Remix",
        title: "3 Lessons From 100 Shows",
        cuts: 3,
        caption: "lesson number one",
        gradient:
          "linear-gradient(155deg, #c9523f 0%, #5a2120 55%, #190f13 100%)",
        videoSrc: "/hero/remix-1.mp4",
      },
      {
        id: "remix-2",
        label: "Remix",
        title: "Fix Retention in 3 Cuts",
        cuts: 3,
        caption: "never cut mid-thought",
        gradient:
          "linear-gradient(155deg, #695485 0%, #2d2342 55%, #14101d 100%)",
        videoSrc: "/hero/remix-2.mp4",
      },
      {
        id: "remix-3",
        label: "Remix",
        title: "Recording to Ready Fast",
        cuts: 3,
        caption: "what actually changed",
        gradient:
          "linear-gradient(155deg, #b87c4b 0%, #4e3120 55%, #1b1210 100%)",
        videoSrc: "/hero/remix-3.mp4",
      },
    ],
  },
  {
    id: "creator",
    input: {
      filename: "CREATOR.MP4",
      meta: "4K Raw",
      videoSrc: "/hero/source-raw-2.mp4",
    },
    singles: [
      {
        id: "single-2-1",
        label: "Single",
        title: "Under-$200 Desk Setup",
        duration: "24s",
        caption: "all you need is",
        gradient:
          "linear-gradient(155deg, #525969 0%, #232833 55%, #14161c 100%)",
        videoSrc: "/hero/single-2-1.mp4",
      },
      {
        id: "single-2-2",
        label: "Single",
        title: "Stop Scripting Every Word",
        duration: "31s",
        caption: "just talk like this",
        gradient:
          "linear-gradient(155deg, #8b5b49 0%, #3d241d 55%, #1a1110 100%)",
        videoSrc: "/hero/single-2-2.mp4",
      },
      {
        id: "single-2-3",
        label: "Single",
        title: "The 3-Second Watch Rule",
        duration: "37s",
        caption: "in the first three",
        gradient:
          "linear-gradient(155deg, #4b6260 0%, #1f302f 55%, #111819 100%)",
        videoSrc: "/hero/single-2-3.mp4",
      },
    ],
    remixes: [
      {
        id: "remix-2-1",
        label: "Remix",
        title: "3 Habits That Grew Fast",
        cuts: 3,
        caption: "habit number one",
        gradient:
          "linear-gradient(155deg, #c25547 0%, #522020 55%, #180f12 100%)",
        videoSrc: "/hero/remix-2-1.mp4",
      },
      {
        id: "remix-2-2",
        label: "Remix",
        title: "Editing Mistakes to Cut",
        cuts: 3,
        caption: "never cut mid-thought",
        gradient:
          "linear-gradient(155deg, #6b5882 0%, #2c223d 55%, #14101b 100%)",
        videoSrc: "/hero/remix-2-2.mp4",
      },
      {
        id: "remix-2-3",
        label: "Remix",
        title: "Full Creator Workflow",
        cuts: 3,
        caption: "here's the full stack",
        gradient:
          "linear-gradient(155deg, #a6744f 0%, #452d1d 55%, #19110e 100%)",
        videoSrc: "/hero/remix-2-3.mp4",
      },
    ],
  },
];

export function HeroPipelineStage() {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [sceneIdx, setSceneIdx] = useState(0);
  const activeScene = HERO_SCENES[sceneIdx]!;

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    const mm = gsap.matchMedia();

    const buildTimeline = (isDesktop: boolean) => {
      const ctx = gsap.context(() => {
        const tl = gsap.timeline({
          repeat: -1,
          repeatDelay: 0.25,
        });

        // Initial hidden states
        gsap.set(".mg-input-active", {
          autoAlpha: 0,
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
          autoAlpha: 1,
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
                autoAlpha: 0,
                scale: 0.96,
                duration: 0.95,
                ease: "power2.inOut",
              }
            : {
                y: 88,
                clipPath: "inset(0% 0% 100% 0%)",
                autoAlpha: 0,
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

        // Swap to the next video scene seamlessly while everything is hidden
        tl.call(
          () => {
            setSceneIdx((prev) => (prev + 1) % HERO_SCENES.length);
          },
          [],
          6.08,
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
                {HERO_SCENES.map((scene, idx) => (
                  <video
                    key={scene.id}
                    src={scene.input.videoSrc}
                    autoPlay
                    loop
                    muted
                    playsInline
                    preload="auto"
                    className={`lp-mg__video ${idx !== sceneIdx ? "is-scene-hidden" : ""}`}
                  />
                ))}
              </div>
              <figcaption className="lp-mg__raw-cap">
                <span className="lp-mg__filename">
                  {activeScene.input.filename}
                </span>
                <span className="lp-mg__raw-meta">Source</span>
              </figcaption>
            </figure>

            {/* Primary travelling card that glides across & slices through the cut line */}
            <figure className="lp-mg__raw lp-mg__raw--active mg-input-active">
              <div className="lp-mg__raw-media">
                {HERO_SCENES.map((scene, idx) => (
                  <video
                    key={scene.id}
                    src={scene.input.videoSrc}
                    autoPlay
                    loop
                    muted
                    playsInline
                    preload="auto"
                    className={`lp-mg__video ${idx !== sceneIdx ? "is-scene-hidden" : ""}`}
                  />
                ))}
              </div>
              <figcaption className="lp-mg__raw-cap">
                <span className="lp-mg__filename">
                  {activeScene.input.filename}
                </span>
                <span className="lp-mg__raw-meta">
                  {activeScene.input.meta}
                </span>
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
                {activeScene.singles.length} standalone · 9:16
              </span>
            </div>

            <div className="lp-mg__row">
              {[0, 1, 2].map((slotIdx) => {
                const clip = activeScene.singles[slotIdx]!;
                return (
                  <div key={slotIdx} className="lp-mg__card mg-single-card">
                    <div
                      className="lp-mg__card-media"
                      style={{ background: clip.gradient }}
                    >
                      {HERO_SCENES.map((scene, sIdx) => (
                        <video
                          key={scene.singles[slotIdx]!.id}
                          src={scene.singles[slotIdx]!.videoSrc}
                          autoPlay
                          loop
                          muted
                          playsInline
                          preload="auto"
                          className={`lp-mg__video ${sIdx !== sceneIdx ? "is-scene-hidden" : ""}`}
                        />
                      ))}
                      <span className="lp-mg__scrim" aria-hidden="true" />
                      <span className="lp-mg__badge">{clip.label}</span>
                      <span className="lp-mg__dur">{clip.duration}</span>
                      <span className="lp-mg__caption">{clip.caption}</span>
                    </div>
                    <p className="lp-mg__card-title">{clip.title}</p>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Bottom Bucket: Remix Stitches */}
          <div className="lp-mg__bucket lp-mg__bucket--remix mg-bucket-remix">
            <div className="lp-mg__bucket-head">
              <span className="lp-mg__bucket-title">
                <Icon
                  icon="solar:magic-stick-3-linear"
                  className="h-3.5 w-3.5"
                />
                Remix Stitches
              </span>
              <span className="lp-mg__bucket-count">
                {activeScene.remixes.length} multi-cut · 9:16
              </span>
            </div>

            <div className="lp-mg__row">
              {[0, 1, 2].map((slotIdx) => {
                const clip = activeScene.remixes[slotIdx]!;
                return (
                  <div
                    key={slotIdx}
                    className="lp-mg__card lp-mg__card--remix mg-remix-card"
                  >
                    <div
                      className="lp-mg__card-media"
                      style={{ background: clip.gradient }}
                    >
                      {HERO_SCENES.map((scene, sIdx) => (
                        <video
                          key={scene.remixes[slotIdx]!.id}
                          src={scene.remixes[slotIdx]!.videoSrc}
                          autoPlay
                          loop
                          muted
                          playsInline
                          preload="auto"
                          className={`lp-mg__video ${sIdx !== sceneIdx ? "is-scene-hidden" : ""}`}
                        />
                      ))}
                      <span className="lp-mg__scrim" aria-hidden="true" />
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
                    </div>
                    <p className="lp-mg__card-title">{clip.title}</p>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
