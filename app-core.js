// Прямая работа с Supabase REST API через встроенный fetch() — без внешних CDN-библиотек
(function () {
  const CFG = window.APP_CONFIG || {};
  const rawUrl = String(CFG.SUPABASE_URL || "").trim().replace(/\/rest\/v1\/?$/i, "").replace(/\/+$/, "");
  const apiKey = String(CFG.SUPABASE_ANON_KEY || "").trim();

  const isCloudConfigured = Boolean(
    rawUrl.startsWith("http") &&
    apiKey.length > 15 &&
    !apiKey.includes("ВСТАВЬТЕ")
  );

  const LOCAL_KEY = "rtk_goroda_rossii_2026_state_v4";
  const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("rtk_poll_sync_v4") : null;

  function getDefaultLocalData() {
    return {
      state: {
        current_view: "welcome",
        active_poll: 1,
        show_results: false,
        updated_at: new Date().toISOString()
      },
      votes: [],
      adjustments: {
        1: [0, 0, 0, 0],
        2: [0, 0, 0, 0],
        3: [0, 0, 0, 0]
      }
    };
  }

  function readLocal() {
    try {
      const raw = localStorage.getItem(LOCAL_KEY);
      if (!raw) return getDefaultLocalData();
      return Object.assign(getDefaultLocalData(), JSON.parse(raw));
    } catch (e) {
      return getDefaultLocalData();
    }
  }

  function writeLocal(data) {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(data));
    if (channel) channel.postMessage({ type: "sync", ts: Date.now() });
  }

  function buildHeaders(extra) {
    const h = {
      "apikey": apiKey,
      "Content-Type": "application/json",
      "Accept": "application/json"
    };
    if (apiKey.startsWith("eyJ")) {
      h["Authorization"] = "Bearer " + apiKey;
    }
    return Object.assign(h, extra || {});
  }

  async function sbFetch(path, options) {
    const url = rawUrl + "/rest/v1/" + path;
    const opts = Object.assign({ method: "GET", cache: "no-store" }, options || {});
    opts.headers = buildHeaders(opts.headers);

    let res;
    try {
      res = await fetch(url, opts);
    } catch (netErr) {
      throw new Error("Нет соединения с Supabase (" + (netErr.message || "ошибка сети / блокировка") + ")");
    }

    const text = await res.text();
    let json = null;
    if (text) {
      try { json = JSON.parse(text); } catch (e) { json = null; }
    }

    if (!res.ok) {
      const msg = (json && (json.message || json.error || json.hint || json.details)) || text || ("HTTP " + res.status);
      const err = new Error("HTTP " + res.status + ": " + msg);
      err.status = res.status;
      err.code = json && json.code;
      throw err;
    }

    return json;
  }

  window.PollStore = {
    mode: isCloudConfigured ? "cloud" : "demo",
    endpoint: rawUrl,
    lastError: null,

    getDeviceId() {
      let id = localStorage.getItem("rtk_device_id");
      if (!id) {
        id = "dev_" + Math.random().toString(36).slice(2, 10) + "_" + Date.now().toString(36);
        localStorage.setItem("rtk_device_id", id);
      }
      return id;
    },

    getMyVotesMap() {
      try {
        return JSON.parse(localStorage.getItem("rtk_my_votes") || "{}");
      } catch (e) {
        return {};
      }
    },

    setMyVoteLocal(pollId, optionIdx) {
      const map = this.getMyVotesMap();
      map[pollId] = optionIdx;
      localStorage.setItem("rtk_my_votes", JSON.stringify(map));
    },

    clearMyVotesLocal(pollId) {
      if (pollId === 0) {
        localStorage.removeItem("rtk_my_votes");
      } else {
        const map = this.getMyVotesMap();
        delete map[pollId];
        localStorage.setItem("rtk_my_votes", JSON.stringify(map));
      }
    },

    async fetchAll() {
      if (!isCloudConfigured) {
        this.lastError = null;
        const local = readLocal();
        return {
          state: local.state,
          votes: local.votes,
          adjustments: local.adjustments
        };
      }

      try {
        const [stArr, vtArr, adjArr] = await Promise.all([
          sbFetch("session_state?id=eq.1&select=*"),
          sbFetch("poll_votes?select=poll_id,option_idx,source,device_id"),
          sbFetch("poll_adjustments?select=poll_id,option_idx,extra_votes")
        ]);

        const adjustments = { 1: [0, 0, 0, 0], 2: [0, 0, 0, 0], 3: [0, 0, 0, 0] };
        if (Array.isArray(adjArr)) {
          adjArr.forEach((r) => {
            if (adjustments[r.poll_id] && r.option_idx >= 0 && r.option_idx < 4) {
              adjustments[r.poll_id][r.option_idx] = r.extra_votes || 0;
            }
          });
        }

        const stateRow = Array.isArray(stArr) && stArr.length > 0 ? stArr[0] : getDefaultLocalData().state;
        this.lastError = null;

        return {
          state: stateRow,
          votes: Array.isArray(vtArr) ? vtArr : [],
          adjustments
        };
      } catch (err) {
        this.lastError = err.message || String(err);
        throw err;
      }
    },

    computePollStats(pollId, votes, adjustments) {
      const qrCounts = [0, 0, 0, 0];
      const maxCounts = [0, 0, 0, 0];
      const adj = (adjustments && adjustments[pollId]) ? adjustments[pollId] : [0, 0, 0, 0];

      votes.forEach((v) => {
        if (v.poll_id === pollId && v.option_idx >= 0 && v.option_idx < 4) {
          if (v.source === "max") {
            maxCounts[v.option_idx]++;
          } else {
            qrCounts[v.option_idx]++;
          }
        }
      });

      const totals = [0, 0, 0, 0].map((_, i) => qrCounts[i] + maxCounts[i] + (adj[i] || 0));
      const grandTotal = totals.reduce((a, b) => a + b, 0);
      const qrTotal = qrCounts.reduce((a, b) => a + b, 0);
      const maxTotal = maxCounts.reduce((a, b) => a + b, 0) + adj.reduce((a, b) => a + b, 0);

      const percentages = totals.map((val) => {
        if (grandTotal === 0) return 0;
        return Math.round((val / grandTotal) * 100);
      });

      return {
        qrCounts,
        maxCounts,
        adj,
        totals,
        percentages,
        grandTotal,
        qrTotal,
        maxTotal
      };
    },

    async submitVote(pollId, optionIdx, source) {
      const deviceId = this.getDeviceId();
      if (!isCloudConfigured) {
        const local = readLocal();
        const exists = local.votes.some((v) => v.poll_id === pollId && v.device_id === deviceId);
        if (!exists) {
          local.votes.push({
            poll_id: pollId,
            option_idx: optionIdx,
            source: source || "qr",
            device_id: deviceId
          });
          writeLocal(local);
        }
        this.setMyVoteLocal(pollId, optionIdx);
        return { ok: true };
      }

      try {
        await sbFetch("poll_votes", {
          method: "POST",
          headers: { "Prefer": "return=minimal" },
          body: JSON.stringify({
            poll_id: pollId,
            option_idx: optionIdx,
            source: source || "qr",
            device_id: deviceId
          })
        });
      } catch (err) {
        if (err.code !== "23505" && err.status !== 409) {
          throw err;
        }
      }

      this.setMyVoteLocal(pollId, optionIdx);
      return { ok: true };
    },

    async adminSetState(pin, view, activePoll, showResults) {
      if (!isCloudConfigured) {
        if (pin !== CFG.ADMIN_PIN) throw new Error("Неверный PIN-код");
        const local = readLocal();
        local.state = {
          current_view: view,
          active_poll: activePoll,
          show_results: showResults,
          updated_at: new Date().toISOString()
        };
        writeLocal(local);
        return;
      }

      await sbFetch("rpc/admin_set_state", {
        method: "POST",
        body: JSON.stringify({
          p_pin: pin,
          p_view: view,
          p_poll: activePoll,
          p_show_results: showResults
        })
      });
    },

    async adminSetAdjustments(pin, pollId, adjArray) {
      const clean = adjArray.map((n) => Math.max(0, parseInt(n, 10) || 0));
      if (!isCloudConfigured) {
        if (pin !== CFG.ADMIN_PIN) throw new Error("Неверный PIN-код");
        const local = readLocal();
        local.adjustments[pollId] = clean;
        writeLocal(local);
        return;
      }

      await sbFetch("rpc/admin_set_adjustments", {
        method: "POST",
        body: JSON.stringify({
          p_pin: pin,
          p_poll_id: pollId,
          p_adj: clean
        })
      });
    },

    async adminResetVotes(pin, pollId) {
      if (!isCloudConfigured) {
        if (pin !== CFG.ADMIN_PIN) throw new Error("Неверный PIN-код");
        const local = readLocal();
        if (pollId === 0) {
          local.votes = [];
          local.adjustments = { 1: [0, 0, 0, 0], 2: [0, 0, 0, 0], 3: [0, 0, 0, 0] };
        } else {
          local.votes = local.votes.filter((v) => v.poll_id !== pollId);
          local.adjustments[pollId] = [0, 0, 0, 0];
        }
        writeLocal(local);
        this.clearMyVotesLocal(pollId);
        return;
      }

      await sbFetch("rpc/admin_reset_votes", {
        method: "POST",
        body: JSON.stringify({
          p_pin: pin,
          p_poll_id: pollId
        })
      });
      this.clearMyVotesLocal(pollId);
    },

    subscribe(onChange, intervalMs) {
      if (!isCloudConfigured) {
        window.addEventListener("storage", (e) => {
          if (e.key === LOCAL_KEY) onChange();
        });
        if (channel) {
          channel.onmessage = () => onChange();
        }
        return;
      }

      setInterval(onChange, intervalMs || 2500);
    }
  };
})();
