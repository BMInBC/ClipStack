"use client";

import { Icon } from "@iconify/react";

interface YoutubeFileHelpPanelProps {
  onClose?: () => void;
  onSwitchToUpload?: () => void;
}

export function YoutubeFileHelpPanel({
  onClose,
  onSwitchToUpload,
}: YoutubeFileHelpPanelProps) {
  return (
    <div className="mt-4 rounded-2xl border border-[#f2503f]/30 bg-white p-5 text-left shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#111111] text-white">
            <Icon icon="solar:folder-with-files-linear" className="h-4 w-4" />
          </span>
          <div>
            <h3 className="text-sm font-semibold text-[#111111]">
              Get your YouTube video file
            </h3>
            <p className="text-xs text-[#6f6f6d]">
              ClipStack does not fetch directly from YouTube links. Use one of
              these official ways to get your file, then upload it here:
            </p>
          </div>
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close help panel"
            className="rounded-lg p-1 text-[#6f6f6d] hover:bg-black/5 hover:text-[#111111]"
          >
            <Icon icon="solar:close-circle-linear" className="h-4 w-4" />
          </button>
        )}
      </div>

      <ol className="mt-3.5 grid gap-2.5 text-xs text-[#111111]">
        <li className="rounded-xl border border-black/8 bg-[#ececea]/60 p-3">
          <strong className="font-semibold">
            1. Download your own upload from YouTube Studio:
          </strong>{" "}
          Open{" "}
          <span className="font-medium">YouTube Studio → Content</span>,
          select your video, click the{" "}
          <span className="font-medium">Menu (⋮) → Download</span>, and upload
          that MP4 file here.
        </li>
        <li className="rounded-xl border border-black/8 bg-[#ececea]/60 p-3">
          <strong className="font-semibold">
            2. Full channel export with Google Takeout:
          </strong>{" "}
          If you need a bulk archive of your own videos, export your YouTube
          data via <span className="font-medium">Google Takeout</span> and
          upload the video files directly.
        </li>
        <li className="rounded-xl border border-[#f2503f]/25 bg-[#f2503f]/5 p-3">
          <strong className="font-semibold text-[#111111]">
            3. Best quality — upload your original camera or editing file:
          </strong>{" "}
          YouTube Studio downloads are lower resolution (720p or 360p). Your
          original camera recording or editing export gives noticeably sharper{" "}
          <strong>1080p and 4K</strong> clips.
        </li>
      </ol>

      {onSwitchToUpload && (
        <div className="mt-3.5 flex justify-end">
          <button
            type="button"
            onClick={onSwitchToUpload}
            className="inline-flex items-center gap-1.5 rounded-full bg-[#111111] px-4 py-1.5 text-xs font-medium text-white hover:bg-[#222222]"
          >
            <Icon icon="solar:cloud-upload-linear" className="h-3.5 w-3.5" />
            <span>Upload my video file</span>
          </button>
        </div>
      )}
    </div>
  );
}
