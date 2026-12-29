// @ts-check
// Pluggable ProcessingTool registry.
// Future external tools (e.g., photo upscalers like Real-ESRGAN / Upscayl CLI) register here
// and automatically inherit binary locating, queue management, output naming, and CompareView.
const { handbrakeCliTool } = require('./handbrake-cli');
const { ffmpegVideoTool } = require('./ffmpeg-video');

/** @type {Map<string, any>} */
const registry = new Map();

/**
 * @param {any} tool
 */
function registerTool(tool) {
  if (!tool || typeof tool.id !== 'string' || !tool.id) {
    throw new Error('ProcessingTool must have a non-empty string id');
  }
  registry.set(tool.id, tool);
}

/**
 * @param {string} toolId
 */
function getTool(toolId) {
  return registry.get(toolId) || null;
}

function listTools() {
  return Array.from(registry.values());
}

// Built-in Phase 1 tools
registerTool(handbrakeCliTool);
registerTool(ffmpegVideoTool);

module.exports = {
  registerTool,
  getTool,
  listTools,
};
