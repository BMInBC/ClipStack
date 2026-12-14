import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyAndNormalizeImportUrl,
  DEFAULT_BLOCKED_IMPORT_DOMAINS,
  isLegacyYoutubeImportEnabled,
  RIGHTS_CONFIRMATION_VERSION,
  shouldFlagRepeatInfringer,
} from "../src/imports.js";
import { linkImportSchema, uploadInitSchema } from "../src/schemas.js";
import { isBlockedHostname, isPrivateOrReservedIp } from "../src/ssrf.js";

describe("Import Policy, URL Normalization & Feature Flagging", () => {
  it("disables legacy YouTube importer unless FEATURE_LEGACY_YOUTUBE_IMPORT=true", () => {
    const prev = process.env.FEATURE_LEGACY_YOUTUBE_IMPORT;
    delete process.env.FEATURE_LEGACY_YOUTUBE_IMPORT;
    assert.equal(isLegacyYoutubeImportEnabled(), false);

    process.env.FEATURE_LEGACY_YOUTUBE_IMPORT = "false";
    assert.equal(isLegacyYoutubeImportEnabled(), false);

    process.env.FEATURE_LEGACY_YOUTUBE_IMPORT = "true";
    assert.equal(isLegacyYoutubeImportEnabled(), true);

    if (prev === undefined) {
      delete process.env.FEATURE_LEGACY_YOUTUBE_IMPORT;
    } else {
      process.env.FEATURE_LEGACY_YOUTUBE_IMPORT = prev;
    }
  });

  it("blocks all YouTube domains and configurable blocked domains", () => {
    for (const domain of DEFAULT_BLOCKED_IMPORT_DOMAINS) {
      const res = classifyAndNormalizeImportUrl(`https://${domain}/watch?v=dQw4w9WgXcQ`);
      assert.equal(res.ok, false, `Expected ${domain} to be blocked`);
      if (!res.ok) {
        assert.equal(res.code, "BLOCKED_SOURCE");
        assert.equal(res.isYouTube, true);
      }
    }

    const subdomainYt = classifyAndNormalizeImportUrl(
      "https://studio.youtube.com/video/abc123/edit",
    );
    assert.equal(subdomainYt.ok, false);
    if (!subdomainYt.ok) {
      assert.equal(subdomainYt.code, "BLOCKED_SOURCE");
      assert.equal(subdomainYt.isYouTube, true);
    }

    const customBlocked = classifyAndNormalizeImportUrl(
      "https://vimeo.com/123456",
      { blockedDomains: ["youtube.com", "vimeo.com"] },
    );
    assert.equal(customBlocked.ok, false);
    if (!customBlocked.ok) {
      assert.equal(customBlocked.code, "BLOCKED_SOURCE");
      assert.equal(customBlocked.isYouTube, false);
    }
  });

  it("normalizes single-file Google Drive & Dropbox links and rejects folders", () => {
    const driveFile = classifyAndNormalizeImportUrl(
      "https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view?usp=sharing",
    );
    assert.equal(driveFile.ok, true);
    if (driveFile.ok) {
      assert.equal(driveFile.sourceKind, "google_drive");
      assert.equal(
        driveFile.fetchUrl,
        "https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOpQrStUvWxYz&export=download&confirm=t",
      );
    }

    const driveFolder = classifyAndNormalizeImportUrl(
      "https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp",
    );
    assert.equal(driveFolder.ok, false);
    if (!driveFolder.ok) {
      assert.equal(driveFolder.code, "INVALID_SHARE_LINK");
    }

    const dropboxFile = classifyAndNormalizeImportUrl(
      "https://www.dropbox.com/scl/fi/abcdef12345/demo.mp4?rlkey=xyz&dl=0",
    );
    assert.equal(dropboxFile.ok, true);
    if (dropboxFile.ok) {
      assert.equal(dropboxFile.sourceKind, "dropbox");
      assert.match(dropboxFile.fetchUrl, /[?&]dl=1/);
    }

    const dropboxFolder = classifyAndNormalizeImportUrl(
      "https://www.dropbox.com/scl/fo/abcdef12345/folder?rlkey=xyz",
    );
    assert.equal(dropboxFolder.ok, false);
  });

  it("accepts direct http/https video URLs and rejects unsupported protocols", () => {
    const direct = classifyAndNormalizeImportUrl(
      "https://cdn.example.com/media/podcast-episode-12.mp4",
    );
    assert.equal(direct.ok, true);
    if (direct.ok) {
      assert.equal(direct.sourceKind, "direct_video");
    }

    const ftp = classifyAndNormalizeImportUrl("ftp://cdn.example.com/video.mp4");
    assert.equal(ftp.ok, false);
    if (!ftp.ok) {
      assert.equal(ftp.code, "UNSUPPORTED_PROTOCOL");
    }
  });
});

describe("SSRF Protection (Hostnames & IP Ranges)", () => {
  it("blocks private, loopback, link-local, CGNAT, and internal IPv4/IPv6 addresses", () => {
    const privateIps = [
      "127.0.0.1",
      "10.0.0.5",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "::",
      "fe80::1",
      "fc00::1",
      "fd12:3456:789a::1",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "::ffff:7f00:1",
    ];
    for (const ip of privateIps) {
      assert.equal(isPrivateOrReservedIp(ip), true, `Expected ${ip} to be blocked`);
    }

    const publicIps = ["8.8.8.8", "1.1.1.1", "104.16.132.229", "2606:4700:4700::1111"];
    for (const ip of publicIps) {
      assert.equal(isPrivateOrReservedIp(ip), false, `Expected ${ip} to be allowed`);
    }

    assert.equal(isBlockedHostname("localhost"), true);
    assert.equal(isBlockedHostname("api.internal"), true);
    assert.equal(isBlockedHostname("printer.local"), true);
    assert.equal(isBlockedHostname("cdn.example.com"), false);
  });
});

describe("Rights Confirmation & Repeat-Infringer Policy", () => {
  it("requires explicit rightsConfirmed=true on uploadInitSchema and linkImportSchema", () => {
    const uploadMissing = uploadInitSchema.safeParse({
      filename: "talk.mp4",
      mimeType: "video/mp4",
      sizeBytes: 1024 * 1024,
    });
    assert.equal(uploadMissing.success, false);

    const uploadFalse = uploadInitSchema.safeParse({
      filename: "talk.mp4",
      mimeType: "video/mp4",
      sizeBytes: 1024 * 1024,
      rightsConfirmed: false,
    });
    assert.equal(uploadFalse.success, false);

    const uploadValid = uploadInitSchema.safeParse({
      filename: "talk.mp4",
      mimeType: "video/mp4",
      sizeBytes: 1024 * 1024,
      rightsConfirmed: true,
    });
    assert.equal(uploadValid.success, true);
    if (uploadValid.success) {
      assert.equal(uploadValid.data.rightsTextVersion, RIGHTS_CONFIRMATION_VERSION);
    }

    const linkFalse = linkImportSchema.safeParse({
      url: "https://cdn.example.com/video.mp4",
      rightsConfirmed: false,
    });
    assert.equal(linkFalse.success, false);

    const linkValid = linkImportSchema.safeParse({
      url: "https://cdn.example.com/video.mp4",
      rightsConfirmed: true,
    });
    assert.equal(linkValid.success, true);
  });

  it("flags repeat infringers when valid report count meets or exceeds threshold", () => {
    assert.equal(shouldFlagRepeatInfringer(0, 2), false);
    assert.equal(shouldFlagRepeatInfringer(1, 2), false);
    assert.equal(shouldFlagRepeatInfringer(2, 2), true);
    assert.equal(shouldFlagRepeatInfringer(4, 2), true);
  });
});
