'use strict';

/**
 * McpToolAdapter - Bridge for Model Context Protocol (MCP) Tools & External Extensions
 * 
 * Supports:
 * - Bridging live stdio/HTTP MCP servers from services/mcp_client.js
 * - Syncing connected MCP tools into ToolRegistry with schema & provenance metadata
 * - Registering extension-based plugin tools
 * - Dynamic parameter mapping and execution forwarding
 */
class McpToolAdapter {
  constructor(options = {}) {
    if (options.mcpClient) {
      this.mcpClient = options.mcpClient;
    } else {
      try {
        this.mcpClient = require('../../services/mcp_client');
      } catch (_) {
        this.mcpClient = null;
      }
    }
    this.externalTools = new Map();
    this.profileId = options.profileId || 'prof_default';
  }

  registerExternalTool({ name, description, parameters, handler, category = 'mcp' }) {
    if (!name || typeof handler !== 'function') {
      throw new Error('External tool must provide a name and execution handler function');
    }
    const def = {
      name,
      description: description || `External MCP tool: ${name}`,
      parameters: parameters || { type: 'object', properties: {} },
      category,
      isExternal: true,
      handler
    };
    this.externalTools.set(name, def);
    return def;
  }

  unregisterExternalTool(name) {
    return this.externalTools.delete(name);
  }

  getExternalTools(profileId = this.profileId) {
    const tools = Array.from(this.externalTools.values());
    if (this.mcpClient && typeof this.mcpClient.getAllTools === 'function') {
      try {
        const mcpDefs = this.mcpClient.getAllTools(profileId) || [];
        for (const def of mcpDefs) {
          const fn = def.function || def;
          if (fn.name && !this.externalTools.has(fn.name)) {
            tools.push({
              name: fn.name,
              description: fn.description || `MCP tool: ${fn.name}`,
              parameters: fn.parameters || { type: 'object', properties: {} },
              category: 'mcp',
              isExternal: true,
              fromMcpClient: true
            });
          }
        }
      } catch (_) {}
    }
    return tools;
  }

  /**
   * Sync all connected MCP server tools and registered external tools into a ToolRegistry
   */
  syncToRegistry(registry, profileId = this.profileId) {
    if (!registry || typeof registry.register !== 'function') return [];
    const registered = [];

    if (this.mcpClient && typeof this.mcpClient.registerConnectedTools === 'function') {
      try {
        const mcpIds = this.mcpClient.registerConnectedTools(registry, profileId) || [];
        registered.push(...mcpIds);
      } catch (_) {}
    }

    for (const tool of this.externalTools.values()) {
      if (!registry.get(tool.name)) {
        registry.register({
          id: tool.name,
          version: '1.0.0',
          description: tool.description,
          inputSchema: tool.parameters,
          riskCategory: 'external',
          permissions: ['mcp:call'],
          provenance: { source: `external:${tool.category}`, trustLevel: 'registered-extension' },
          execute: (args, ctx) => this.executeExternalTool(tool.name, args, ctx)
        });
        registered.push(tool.name);
      }
    }

    return registered;
  }

  async executeExternalTool(name, args = {}, context = {}) {
    const tool = this.externalTools.get(name);
    if (tool) {
      try {
        const res = await tool.handler(args, context);
        return typeof res === 'object' && res !== null ? res : { ok: true, result: res };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }

    if (this.mcpClient && typeof this.mcpClient.isMcpTool === 'function' && this.mcpClient.isMcpTool(name)) {
      try {
        const res = await this.mcpClient.executeTool(name, args, context.profileId || this.profileId);
        return typeof res === 'object' && res !== null ? res : { ok: true, result: res };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }

    return { ok: false, error: `External tool '${name}' is not registered` };
  }
}

module.exports = McpToolAdapter;
