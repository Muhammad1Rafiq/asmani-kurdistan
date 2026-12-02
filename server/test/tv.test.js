// Reading the live video id out of a YouTube channel's /live page (server/src/tv.js), with no network.
//   cd server && npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { videoFromPage } from "../src/tv.js";

const ID = "AbCdEfGhI_1";
const endpoint = `"currentVideoEndpoint":{"clickTrackingParams":"CAAQ","commandMetadata":{"webCommandMetadata":{"url":"/watch?v=${ID}","webPageType":"WEB_PAGE_TYPE_WATCH","rootVe":3832}},"watchEndpoint":{"videoId":"${ID}","watchEndpointSupportedOnesieConfig":{}}}`;

test("canonical watch link of a live page", () => {
  assert.equal(videoFromPage(`<link rel="canonical" href="https://www.youtube.com/watch?v=${ID}"> "isLive":true`), ID);
});

test("bot-check page without a canonical link: the id from currentVideoEndpoint", () => {
  assert.equal(videoFromPage(`<html><script>var ytInitialPlayerResponse = {"videoDetails":{"isLive":true}}; var x = {${endpoint}};</script>`), ID);
});

test("a channel that is not live gives null", () => {
  assert.equal(videoFromPage(`<link rel="canonical" href="https://www.youtube.com/watch?v=${ID}"> {${endpoint}}`), null);
  assert.equal(videoFromPage(`"isLive":true <link rel="canonical" href="https://www.youtube.com/channel/UCos52azQNBgW63_9uDJoPDA">`), null);
  assert.equal(videoFromPage(undefined), null);
});
