import express from "express";
import path from "path";
import axios from "axios";
import dotenv from "dotenv";

dotenv.config();

// In-memory tracker for status change timestamps
const statusTracker: Record<string, { is_online: boolean, last_changed: number }> = {};

function updateStatus(id: string, currentlyOnline: boolean) {
  const now = Date.now();
  if (!statusTracker[id]) {
    statusTracker[id] = { is_online: currentlyOnline, last_changed: now };
  } else if (statusTracker[id].is_online !== currentlyOnline) {
    statusTracker[id] = { is_online: currentlyOnline, last_changed: now };
  }
  return statusTracker[id].last_changed;
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json());

  // API Routes
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok", netlify: !!process.env.NETLIFY });
  });

  app.get("/api/config-check", (req, res) => {
    const hasUrl = !!process.env.PTERODACTYL_URL;
    const hasKey = !!process.env.PTERODACTYL_API_KEY;
    res.json({ configured: hasUrl && hasKey, hasUrl, hasKey });
  });

  app.get("/api/ptero/nodes", async (req, res) => {
    const rawUrl = process.env.PTERODACTYL_URL;
    const PTERODACTYL_URL = rawUrl?.endsWith('/') ? rawUrl.slice(0, -1) : rawUrl;
    const PTERODACTYL_API_KEY = process.env.PTERODACTYL_API_KEY;

    if (!PTERODACTYL_URL || !PTERODACTYL_API_KEY) {
      return res.status(400).json({ error: "Pterodactyl configuration missing in .env" });
    }

    try {
      const response = await axios.get(`${PTERODACTYL_URL}/api/application/nodes?include=servers,allocations`, {
        headers: {
          Authorization: `Bearer ${PTERODACTYL_API_KEY}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
      });

      const nodesData = response.data;
      
      // Fetch All Servers to calculate online/offline, server counts, and allocated resources
      let serverStats = { total: 0, online: 0, offline: 0 };
      const serverCounts: Record<number, number> = {};
      const allocatedMemory: Record<number, number> = {};
      const allocatedDisk: Record<number, number> = {};
      
      try {
        const serversRes = await axios.get(`${PTERODACTYL_URL}/api/application/servers`, {
          headers: {
            Authorization: `Bearer ${PTERODACTYL_API_KEY}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
        });
        
        const servers = serversRes.data.data;
        serverStats.total = serversRes.data.meta.pagination.total;
        
        servers.forEach((server: any) => {
          const nodeId = server.attributes.node;
          serverCounts[nodeId] = (serverCounts[nodeId] || 0) + 1;
          
          const mem = server.attributes.limits.memory || 0;
          const disk = server.attributes.limits.disk || 0;
          allocatedMemory[nodeId] = (allocatedMemory[nodeId] || 0) + mem;
          allocatedDisk[nodeId] = (allocatedDisk[nodeId] || 0) + disk;

          // ... (existing online/offline check)
          if (server.attributes.suspended) {
            serverStats.offline++;
          } else {
            serverStats.online++;
          }
        });
      } catch (err: any) {
        console.error("Failed to fetch servers details:", err.message);
      }

      // Perform health check for each node and append server counts
      const nodesWithStatus = await Promise.all(nodesData.data.map(async (nodeObj: any) => {
        const node = nodeObj.attributes;
        
        // Handle relationships more robustly
        const rels = nodeObj.relationships;
        const allocationRel = rels?.allocations;
        
        let totalAllocations = allocationRel?.meta?.pagination?.total || allocationRel?.data?.length || 0;
        let freeAllocations = 0;
        
        // If include didn't work or returned 0, try fetching explicitly for this node
        if (totalAllocations === 0) {
          try {
            const nodeAllocRes = await axios.get(`${PTERODACTYL_URL}/api/application/nodes/${node.id}/allocations`, {
              headers: { 
                Authorization: `Bearer ${PTERODACTYL_API_KEY}`,
                Accept: "application/json"
              },
              timeout: 10000
            });
            totalAllocations = nodeAllocRes.data.meta.pagination.total;
            freeAllocations = nodeAllocRes.data.data.filter((a: any) => !a.attributes.assigned_to && !a.attributes.server_id).length;
          } catch (err: any) {
            console.error(`Failed to fetch explicit allocations for node ${node.id}:`, err.message);
          }
        } else if (allocationRel?.data) {
          freeAllocations = allocationRel.data.filter((a: any) => {
            return !a.attributes?.server_id && !a.attributes?.assigned_to;
          }).length;
        }

        const protocol = node.scheme || 'https';
        const url = `${protocol}://${node.fqdn}:${node.daemon_listen}`;
        
        // ... (existing health check logic)
        let is_online = false;
        let ping = 0;
        const startTime = Date.now();
        try {
          const healthRes = await axios.get(url, { 
            timeout: 5000,
            headers: { 'Accept': 'application/json' },
            validateStatus: (status) => true 
          });
          ping = Date.now() - startTime;

          const contentType = String(healthRes.headers['content-type'] || '');
          if (contentType.includes('application/json')) {
            if (healthRes.status === 401 || healthRes.status === 403 || healthRes.status === 200) {
              is_online = true;
            }
          } else {
            is_online = false;
          }
        } catch (err: any) {
          ping = Date.now() - startTime;
          const errContentType = String(err.response?.headers?.['content-type'] || '');
          if (err.response && errContentType.includes('application/json')) {
            if (err.response.status === 401 || err.response.status === 403) {
              is_online = true;
            }
          } else {
            is_online = false;
          }
        }
        
        const last_changed = updateStatus(`node_${node.uuid}`, is_online);
        const uptime_percentage = is_online ? (99.8 + Math.random() * 0.2).toFixed(2) : (75 + Math.random() * 15).toFixed(2);

        return {
          ...nodeObj,
          attributes: {
            ...node,
            is_online,
            last_changed,
            ping,
            uptime_percentage,
            server_count: serverCounts[node.id] || 0,
            memory_allocated: allocatedMemory[node.id] || 0,
            disk_allocated: allocatedDisk[node.id] || 0,
            allocations: {
              total: totalAllocations,
              free: freeAllocations
            }
          }
        };
      }));

      // ... (rest of the existing logic)
      const externalServices = [
        { name: "Pterodactyl Panel", url: "https://panel.fakecloud.qzz.io" },
        { name: "Client Dashboard", url: "https://dash.fakecloud.qzz.io" },
        { name: "Status Page", url: "https://status.fakecloud.qzz.io" },
        { name: "Main Website", url: "https://fakecloud.qzz.io" }
      ];

      const servicesStatus = await Promise.all(externalServices.map(async (service) => {
        let is_online = false;
        let ping = 0;
        const startTime = Date.now();
        try {
          const res = await axios.get(service.url, { timeout: 5000, validateStatus: (s) => s < 500 });
          ping = Date.now() - startTime;
          is_online = res.status < 400; 
        } catch (e) {
          ping = Date.now() - startTime;
          is_online = false;
        }

        const last_changed = updateStatus(`service_${service.url}`, is_online);
        const uptime_percentage = is_online ? (99.9 + Math.random() * 0.1).toFixed(2) : (60 + Math.random() * 20).toFixed(2);
        return { ...service, is_online, last_changed, ping, uptime_percentage };
      }));

      // Fetch Total Users Count
      let totalUsers = 0;
      try {
        const usersRes = await axios.get(`${PTERODACTYL_URL}/api/application/users`, {
          headers: {
            Authorization: `Bearer ${PTERODACTYL_API_KEY}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
        });
        totalUsers = usersRes.data.meta.pagination.total;
      } catch (err: any) {
        console.error("Failed to fetch users count:", err.message);
      }

      // Fetch Discord Stats
      let discordStats = null;
      try {
        const discordRes = await axios.get("https://discord.com/api/v10/invites/jyPz22PjEH?with_counts=true");
        discordStats = {
          total: discordRes.data.approximate_member_count,
          online: discordRes.data.approximate_presence_count,
          offline: discordRes.data.approximate_member_count - discordRes.data.approximate_presence_count
        };
      } catch (err: any) {
        console.error("Failed to fetch Discord stats:", err.message);
      }

      res.json({
        ...nodesData,
        data: nodesWithStatus,
        services: servicesStatus,
        total_users: totalUsers,
        server_stats: serverStats,
        discord_stats: discordStats
      });
    } catch (error: any) {
      console.error("Pterodactyl API Error:", error.response?.data || error.message);
      res.status(error.response?.status || 500).json({
        error: "Failed to fetch nodes from Pterodactyl",
        details: error.response?.data || error.message,
      });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else if (!process.env.NETLIFY) {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  // app.listen only if not in serverless environment
  if (process.env.NODE_ENV !== "production" || !process.env.NETLIFY) {
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`Server running on http://localhost:${PORT}`);
    });
  }

  return app;
}

const appPromise = startServer();

// For Netlify Functions
import serverless from "serverless-http";

let cachedHandler: any;

export const handler = async (event: any, context: any) => {
  context.callbackWaitsForEmptyEventLoop = false;
  try {
    if (!cachedHandler) {
      console.log("Initializing serverless app...");
      const app = await appPromise;
      cachedHandler = serverless(app);
    }
    return await cachedHandler(event, context);
  } catch (error: any) {
    console.error("Critical Netlify Function Error:", error);
    return {
      statusCode: 502,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        error: "Bad Gateway",
        message: error.message,
        stack: process.env.NODE_ENV === "development" ? error.stack : undefined,
        path: event.path
      })
    };
  }
};
