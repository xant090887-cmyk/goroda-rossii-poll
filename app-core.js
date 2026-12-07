// Общая логика синхронизации (Supabase Realtime + авто-резерв LocalStorage/BroadcastChannel)
(function () {
  const CFG = window.APP_CONFIG;
  const isSupabaseConfigured = Boolean(
    CFG.SUPABASE_URL &&
    CFG.SUPABASE_ANON_KEY &&
    CFG.SUPABASE_URL.startsWith("http")
  );

  const LOCAL_KEY = "rtk_goroda_rossii_2026_state_v1";
  const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("rtk_poll_sync") : null;

  function getDefaultLocalData() {
    return {
      state: {
        current_view: "welcome",
        active_poll: 1,
        show_results: false,
        updated_at: new Date().toISOString()
      },
      votes: [], // { poll_id, option_idx, source, device_id }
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
      const parsed = JSON.parse(raw);
      return Object.assign(getDefaultLocalData(), parsed);
    } catch (e) {
      return getDefaultLocalData();
    }
  }

  function writeLocal(data) {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(data));
    if (channel) channel.postMessage({ type: "sync", ts: Date.now() });
  }

  let sb = null;
  if (isSupabaseConfigured && window.supabase) {
    sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);
  }

  window.PollStore = {
    mode: sb ? "cloud" : "demo",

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
      if (!sb) {
        const local = readLocal();
        return {
          state: local.state,
          votes: local.votes,
          adjustments: local.adjustments
        };
      }

      const [stRes, vtRes, adjRes] = await Promise.all([
        sb.from("session_state").select("*").eq("id", 1).single(),
        sb.from("poll_votes").select("poll_id, option_idx, source, device_id"),
        sb.from("poll_adjustments").select("poll_id, option_idx, extra_votes")
      ]);

      const adjustments = { 1: [0, 0, 0, 0], 2: [0, 0, 0, 0], 3: [0, 0, 0, 0] };
      if (adjRes.data) {
        adjRes.data.forEach((r) => {
          if (adjustments[r.poll_id] && r.option_idx >= 0 && r.option_idx < 4) {
            adjustments[r.poll_id][r.option_idx] = r.extra_votes || 0;
          }
        });
      }

      return {
        state: stRes.data || getDefaultLocalData().state,
        votes: vtRes.data || [],
        adjustments
      };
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
      if (!sb) {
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

      const { error } = await sb.from("poll_votes").insert({
        poll_id: pollId,
        option_idx: optionIdx,
        source: source || "qr",
        device_id: deviceId
      });

      // Код 23505 = устройство уже проголосовало в этом опросе
      if (error && error.code !== "23505") {
        throw error;
      }
      this.setMyVoteLocal(pollId, optionIdx);
      return { ok: true };
    },

    async adminSetState(pin, view, activePoll, showResults) {
      if (!sb) {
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
      const { error } = await sb.rpc("admin_set_state", {
        p_pin: pin,
        p_view: view,
        p_poll: activePoll,
        p_show_results: showResults
      });
      if (error) throw error;
    },

    async adminSetAdjustments(pin, pollId, adjArray) {
      if (!sb) {
        if (pin !== CFG.ADMIN_PIN) throw new Error("Неверный PIN-код");
        const local = readLocal();
        local.adjustments[pollId] = adjArray.map((n) => Math.max(0, parseInt(n, 10) || 0));
        writeLocal(local);
        return;
      }
      const { error } = await sb.rpc("admin_set_adjustments", {
        p_pin: pin,
        p_poll_id: pollId,
        p_adj: adjArray.map((n) => Math.max(0, parseInt(n, 10) || 0))
      });
      if (error) throw error;
    },

    async adminResetVotes(pin, pollId) {
      if (!sb) {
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
      const { error } = await sb.rpc("admin_reset_votes", {
        p_pin: pin,
        p_poll_id: pollId
      });
      if (error) throw error;
      this.clearMyVotesLocal(pollId);
    },

    subscribe(onChange) {
      if (!sb) {
        window.addEventListener("storage", (e) => {
          if (e.key === LOCAL_KEY) onChange();
        });
        if (channel) {
          channel.onmessage = () => onChange();
        }
        return;
      }

      sb.channel("rtk-live-session")
        .on("postgres_changes", { event: "*", schema: "public", table: "session_state" }, onChange)
        .on("postgres_changes", { event: "*", schema: "public", table: "poll_votes" }, onChange)
        .on("postgres_changes", { event: "*", schema: "public", table: "poll_adjustments" }, onChange)
        .subscribe();

      // Страховочный опрос раз в 4 секунды на случай нестабильного Wi-Fi на площадке
      setInterval(onChange, 4000);
    }
  };
})();
