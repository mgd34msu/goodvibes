#!/usr/bin/env bash
set -euo pipefail
node --input-type=module -e '
import assert from "node:assert/strict";
import { generateToc } from "./toc.mjs";
const md = [
  "# Intro",
  "## Setup & Install",
  "```sh",
  "# Not a heading",
  "## Also ignored",
  "```",
  "## Notes",
  "### Notes",
].join("\n");
assert.equal(generateToc(md), [
  "- [Intro](#intro)",
  "  - [Setup & Install](#setup--install)",
  "  - [Notes](#notes)",
  "    - [Notes](#notes-1)",
].join("\n"));
'
