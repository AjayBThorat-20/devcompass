// src/features/unused/index.js

const { ALL_UNUSED_CATEGORIES, parseSelectedTypes, toUnusedIssues, analyzeUnusedCode } = require('./unused.analyzer');
const { runKnipAnalysis, buildEffectiveKnipConfig, normalizeKnipReport } = require('./knip.runner');
const { findUnusedFunctionsInFile, scanAstUnusedCode } = require('./ast-code.scanner');
const { renderUnusedConsole, renderUnusedMarkdown, renderUnusedReport } = require('./renderers');

module.exports = {
  ALL_UNUSED_CATEGORIES,
  parseSelectedTypes,
  toUnusedIssues,
  analyzeUnusedCode,
  runKnipAnalysis,
  buildEffectiveKnipConfig,
  normalizeKnipReport,
  findUnusedFunctionsInFile,
  scanAstUnusedCode,
  renderUnusedConsole,
  renderUnusedMarkdown,
  renderUnusedReport
};
