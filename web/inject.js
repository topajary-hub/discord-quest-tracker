(function() {
	["__questTrackerV6Timer", "__questTrackerV7Timer", "__questTrackerV8Timer", "__questTrackerV9Timer", "__questTrackerV10Timer", "__questTrackerV11Timer"].forEach((tKey) => {
		if (window[tKey]) {
			clearInterval(window[tKey]);
			delete window[tKey];
		}
	});

	if (window.__questTrackerV11 && window.__questTrackerV11._isV11) {
		return JSON.stringify(window.__questTrackerV11.getState());
	}

	["__questTracker", "__questTrackerV2", "__questTrackerV3", "__questTrackerV4", "__questTrackerV5", "__questTrackerV6", "__questTrackerV7", "__questTrackerV8", "__questTrackerV9", "__questTrackerV10"].forEach((key) => {
		try {
			if (window[key] && typeof window[key].stop === "function") {
				window[key].stop();
			}
		} catch (e) {}
	});

	const supportedTasks = [
		"WATCH_VIDEO",
		"PLAY_ON_DESKTOP",
		"STREAM_ON_DESKTOP",
		"PLAY_ACTIVITY",
		"WATCH_VIDEO_ON_MOBILE"
	];

	function loadSavedBool(key, fallback) {
		try {
			const v = window.localStorage?.getItem?.(key);
			if (v === "false") return false;
			if (v === "true") return true;
		} catch (e) {}
		return fallback;
	}

	function saveBool(key, val) {
		try {
			window.localStorage?.setItem?.(key, val ? "true" : "false");
		} catch (e) {}
	}

	const stores = {
		ApplicationStreamingStore: null,
		RunningGameStore: null,
		QuestsStore: null,
		ChannelStore: null,
		GuildChannelStore: null,
		FluxDispatcher: null,
		api: null,
		UserStore: null,
		TokenStore: null,
		SuperProperties: null,
		ApplicationStore: null,
		VirtualCurrencyStore: null,
		ready: false
	};

	const state = {
		isRunning: false,
		autoEnroll: loadSavedBool("kqt_auto_enroll", true),
		autoStart: loadSavedBool("kqt_auto_start", false),
		autoClaim: loadSavedBool("kqt_auto_claim", true),
		currentQuestId: null,
		enrollingIds: new Set(),
		failedEnrollIds: new Set(),
		claimedIds: new Set(),
		claimingIds: new Set(),
		claimErrors: {},
		liveProgress: {},
		apiQuestsCache: [],
		orbBalance: null,
		initialOrbBalance: null,
		lastBalanceFetch: 0,
		lastQuestsFetch: 0,
		cachedUser: null,
		cachedToken: null,
		cachedSuperProps: null,
		authMethod: null,
		fetchingUser: false,
		lastUserFetch: 0,
		isTicking: false,
		captchaRequired: false,
		captchaInfo: null,
		logs: [],
		cleanupFns: [],
		abort: false,
		runToken: 0,
		initError: "Подключение к аккаунту Discord..."
	};

	function addLog(msg, level = "info") {
		const now = new Date().toLocaleTimeString("ru-RU");
		state.logs.unshift({ time: now, text: msg, level });
		if (state.logs.length > 100) state.logs.length = 100;
	}

	function extractAuthToken() {
		if (state.cachedToken && state.cachedToken.length > 20) return state.cachedToken;
		try {
			if (stores.TokenStore && typeof stores.TokenStore.getToken === "function") {
				const t = stores.TokenStore.getToken();
				if (t && typeof t === "string" && t.length > 20) {
					state.cachedToken = t.replace(/^"|"$/g, "");
					return state.cachedToken;
				}
			}
		} catch (e) {}

		try {
			const iframe = document.createElement("iframe");
			iframe.style.display = "none";
			document.body.appendChild(iframe);
			const raw = iframe.contentWindow?.localStorage?.getItem("token");
			iframe.remove();
			if (raw) {
				const clean = raw.replace(/^"|"$/g, "");
				if (clean.length > 20) {
					state.cachedToken = clean;
					return state.cachedToken;
				}
			}
		} catch (e) {}
		return null;
	}

	function getSuperPropertiesBase64() {
		if (state.cachedSuperProps) return state.cachedSuperProps;
		try {
			if (stores.SuperProperties) {
				if (typeof stores.SuperProperties.getSuperPropertiesBase64 === "function") {
					const b64 = stores.SuperProperties.getSuperPropertiesBase64();
					if (b64) {
						state.cachedSuperProps = b64;
						return b64;
					}
				}
				if (typeof stores.SuperProperties.getSuperProperties === "function") {
					const obj = stores.SuperProperties.getSuperProperties();
					if (obj && typeof obj === "object") {
						state.cachedSuperProps = btoa(unescape(encodeURIComponent(JSON.stringify(obj))));
						return state.cachedSuperProps;
					}
				}
			}
		} catch (e) {}

		const fallbackProps = {
			os: "Windows",
			browser: "Discord Client",
			release_channel: "stable",
			client_version: "1.0.9175",
			os_version: "10.0.22631",
			os_arch: "x64",
			app_arch: "x64",
			system_locale: navigator.language || "ru-RU",
			browser_user_agent: navigator.userAgent,
			browser_version: "33.4.0",
			client_build_number: 365000,
			native_build_number: 58200,
			client_event_source: null
		};
		try {
			state.cachedSuperProps = btoa(unescape(encodeURIComponent(JSON.stringify(fallbackProps))));
		} catch (e) {}
		return state.cachedSuperProps;
	}

	function checkAndTriggerCaptcha(errOrBody, sourceLabel) {
		const body = errOrBody?.body || errOrBody;
		if (!body || typeof body !== "object") return false;
		if (Array.isArray(body.captcha_key) || body.captcha_sitekey || body.captcha_service) {
			if (!state.captchaRequired) {
				addLog("Требуется проверка на бота (" + sourceLabel + "). Пройдите капчу в окне Discord.", "warn");
			}
			state.captchaRequired = true;
			state.captchaInfo = {
				service: body.captcha_service || "hcaptcha",
				sitekey: body.captcha_sitekey || "",
				source: sourceLabel,
				detectedAt: Date.now()
			};
			return true;
		}
		return false;
	}

	function isCaptchaModalVisibleInDOM() {
		try {
			const frames = document.querySelectorAll('iframe[src*="hcaptcha.com"], iframe[src*="recaptcha"]');
			for (const f of frames) {
				const rect = f.getBoundingClientRect();
				if (rect.width > 50 && rect.height > 50) return true;
			}
		} catch (e) {}
		return false;
	}

	function tryTriggerNativeClaimInDiscordUI() {
		try {
			if (window.location && !window.location.pathname.includes("quest")) {
				window.history.pushState({}, "", "/quest-home");
				window.dispatchEvent(new PopStateEvent("popstate"));
			}
			setTimeout(() => {
				try {
					const buttons = Array.from(document.querySelectorAll("button"));
					const claimBtn = buttons.find((b) => {
						const txt = (b.innerText || b.textContent || "").trim().toLowerCase();
						return txt.includes("получить награду") || txt.includes("забрать") || txt === "claim reward" || txt === "claim";
					});
					if (claimBtn) claimBtn.click();
				} catch (e) {}
			}, 900);
		} catch (e) {}
	}

	async function discordRequest(method, path, body) {
		const urlPath = path.startsWith("/") ? path : "/" + path;

		if (stores.api) {
			try {
				if (method === "GET" && typeof stores.api.get === "function") {
					const res = await stores.api.get({ url: urlPath });
					return res?.body ?? res;
				}
				if (method === "POST" && typeof stores.api.post === "function") {
					const res = await stores.api.post({ url: urlPath, body: body || {} });
					return res?.body ?? res;
				}
			} catch (e) {
				checkAndTriggerCaptcha(e, urlPath);
				if (e && e.status && e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 404) {
					throw e;
				}
			}
		}

		const token = extractAuthToken();
		const superProps = getSuperPropertiesBase64();
		const headers = {
			"Content-Type": "application/json",
			"Accept": "*/*",
			"X-Discord-Locale": navigator.language || "ru",
			"X-Discord-Timezone": Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/Moscow",
			"X-Debug-Options": "bugReporterEnabled"
		};
		if (token) headers["Authorization"] = token;
		if (superProps) headers["X-Super-Properties"] = superProps;

		const resp = await fetch("https://discord.com/api/v9" + urlPath, {
			method,
			headers,
			credentials: "include",
			body: method === "POST" ? JSON.stringify(body || {}) : undefined
		});

		let jsonBody = null;
		try {
			jsonBody = await resp.json();
		} catch (e) {}

		if (!resp.ok) {
			checkAndTriggerCaptcha(jsonBody, urlPath);
			const err = new Error(jsonBody?.message || ("HTTP " + resp.status));
			err.status = resp.status;
			err.body = jsonBody;
			throw err;
		}
		return jsonBody;
	}

	function buildUserObject(u) {
		if (!u || !u.id) return null;
		const avatarUrl = u.avatar
			? "https://cdn.discordapp.com/avatars/" + u.id + "/" + u.avatar + ".png?size=128"
			: "https://cdn.discordapp.com/embed/avatars/0.png";
		return {
			id: String(u.id),
			username: u.username || "user",
			globalName: u.globalName || u.global_name || u.username || "Discord User",
			avatarUrl: avatarUrl
		};
	}

	async function fetchUserViaRest() {
		if (state.fetchingUser) return;
		const now = Date.now();
		if (now - state.lastUserFetch < 3000) return;
		state.fetchingUser = true;
		state.lastUserFetch = now;
		try {
			const data = await discordRequest("GET", "/users/@me");
			const built = buildUserObject(data);
			if (built) {
				state.cachedUser = built;
				if (!state.authMethod) state.authMethod = "REST API";
			}
		} catch (e) {
		} finally {
			state.fetchingUser = false;
		}
	}

	function ensureModules() {
		const activeUser = stores.UserStore?.getCurrentUser?.();
		if (activeUser && activeUser.id) {
			state.cachedUser = buildUserObject(activeUser);
			if (!state.authMethod) state.authMethod = "Webpack Store";
		}

		if (typeof webpackChunkdiscord_app !== "undefined" && Array.isArray(webpackChunkdiscord_app)) {
			let wpRequire = null;
			try {
				delete window.$;
				wpRequire = webpackChunkdiscord_app.push([[Symbol()], {}, r => r]);
				webpackChunkdiscord_app.pop();
			} catch (e) {}

			if (wpRequire && wpRequire.c) {
				const modules = Object.values(wpRequire.c);
				const findExport = (predicate) => {
					for (const m of modules) {
						const exp = m?.exports;
						if (!exp || typeof exp !== "object") continue;
						try {
							if (predicate(exp)) return exp;
						} catch (e) {}
						let keys;
						try {
							keys = Object.keys(exp);
						} catch (e) {
							continue;
						}
						for (let i = 0; i < keys.length; i++) {
							try {
								const val = exp[keys[i]];
								if (val && (typeof val === "object" || typeof val === "function") && predicate(val)) {
									return val;
								}
							} catch (e) {}
						}
					}
					return null;
				};

				if (!stores.ApplicationStreamingStore) {
					stores.ApplicationStreamingStore = findExport(
						v => v?.__proto__?.getStreamerActiveStreamMetadata || typeof v?.getStreamerActiveStreamMetadata === "function"
					);
				}
				if (!stores.RunningGameStore) {
					stores.RunningGameStore = findExport(
						v => typeof v?.getRunningGames === "function" && typeof v?.getGameForPID === "function"
					);
				}
				if (!stores.QuestsStore) {
					stores.QuestsStore = findExport(
						v => (v?.__proto__?.getQuest || typeof v?.getQuest === "function") && v?.quests instanceof Map
					) || findExport(
						v => v?.__proto__?.getQuest || typeof v?.getQuest === "function"
					);
				}
				if (!stores.ChannelStore) {
					stores.ChannelStore = findExport(
						v => v?.__proto__?.getAllThreadsForParent || typeof v?.getAllThreadsForParent === "function"
					);
				}
				if (!stores.GuildChannelStore) {
					stores.GuildChannelStore = findExport(
						v => v?.__proto__?.getSFWDefaultChannel || typeof v?.getSFWDefaultChannel === "function"
					);
				}
				if (!stores.FluxDispatcher) {
					stores.FluxDispatcher = findExport(
						v => v?.__proto__?.flushWaitQueue || (typeof v?.dispatch === "function" && typeof v?.subscribe === "function" && v?._interceptors)
					);
				}
				if (!stores.api) {
					stores.api = findExport(
						v => typeof v?.get === "function" && typeof v?.post === "function" && typeof v?.patch === "function" && typeof v?.del === "function"
					);
				}
				if (!stores.SuperProperties) {
					stores.SuperProperties = findExport(
						v => typeof v?.getSuperPropertiesBase64 === "function" || typeof v?.getSuperProperties === "function"
					);
				}
				if (!stores.UserStore) {
					stores.UserStore = findExport(
						v => typeof v?.getCurrentUser === "function" && typeof v?.getUser === "function"
					) || findExport(
						v => v?.__proto__?.getCurrentUser && v?.__proto__?.getUser
					);
				}
				if (!stores.TokenStore) {
					stores.TokenStore = findExport(
						v => typeof v?.getToken === "function" && typeof v?.getEmail === "function"
					);
				}
				if (!stores.ApplicationStore) {
					stores.ApplicationStore = findExport(
						v => (v?.__proto__?.getApplication && v?.__proto__?.getApplicationByName) ||
							(typeof v?.getApplication === "function" && typeof v?.getApplicationByName === "function")
					);
				}
				if (!stores.VirtualCurrencyStore) {
					stores.VirtualCurrencyStore = findExport(
						v => v?.getName?.() === "VirtualCurrencyStore" || typeof v?.fetchBalance === "function"
					);
				}
			}
		}

		extractAuthToken();
		getSuperPropertiesBase64();

		const storeUser = stores.UserStore?.getCurrentUser?.();
		if (storeUser && storeUser.id) {
			state.cachedUser = buildUserObject(storeUser);
			state.authMethod = "Webpack UserStore";
		} else if (!state.cachedUser) {
			fetchUserViaRest();
		}

		const hasApiOrToken = Boolean(stores.api || state.cachedToken);
		if (state.cachedUser && (stores.QuestsStore || hasApiOrToken)) {
			if (!stores.ready) {
				stores.ready = true;
				state.initError = null;
				const label = state.cachedUser.globalName || state.cachedUser.username;
				addLog("Вход выполнен: " + label + " (" + (state.authMethod || "CDP") + ").", "ok");
				refreshBalance(true);
				refreshQuestsFromApi(true);
				setTimeout(() => tick(), 120);
			}
			return true;
		}

		state.initError = "Загрузка профиля Discord...";
		return false;
	}

	function formatErr(e) {
		if (!e) return "неизвестная ошибка";
		if (e.body && e.body.message) return e.body.message + (e.status ? " (HTTP " + e.status + ")" : "");
		if (e.message) return e.message;
		return String(e);
	}

	function applyBalance(val) {
		if (val && typeof val === "object" && typeof val.balance === "number") {
			val = val.balance;
		}
		if (typeof val !== "number" || Number.isNaN(val)) return;
		if (state.initialOrbBalance === null) {
			state.initialOrbBalance = val;
		}
		state.orbBalance = val;
	}

	function readStoreBalance() {
		try {
			if (stores.VirtualCurrencyStore) {
				const val = typeof stores.VirtualCurrencyStore.getBalance === "function"
					? stores.VirtualCurrencyStore.getBalance()
					: (stores.VirtualCurrencyStore.balance ?? stores.VirtualCurrencyStore._balance);
				applyBalance(val);
			}
		} catch (e) {}
	}

	async function refreshBalance(force) {
		readStoreBalance();
		const now = Date.now();
		if (!force && state.orbBalance !== null && now - state.lastBalanceFetch < 12000) return;
		state.lastBalanceFetch = now;

		try {
			const body = await discordRequest("GET", "/users/@me/virtual-currency/balance");
			if (body) {
				const num = body.balance ?? body.orb_balance ?? body.virtual_currency_balance;
				applyBalance(num);
			}
			readStoreBalance();
		} catch (e) {
			readStoreBalance();
		}
	}

	async function refreshQuestsFromApi(force) {
		const now = Date.now();
		if (!force && state.apiQuestsCache.length > 0 && now - state.lastQuestsFetch < 9000) return;
		state.lastQuestsFetch = now;
		try {
			const body = await discordRequest("GET", "/quests/@me");
			if (Array.isArray(body?.quests)) {
				state.apiQuestsCache = body.quests;
			} else if (Array.isArray(body)) {
				state.apiQuestsCache = body;
			}
		} catch (e) {}
	}

	function getUserInfo() {
		try {
			const u = stores.UserStore?.getCurrentUser?.();
			if (u && u.id) {
				const built = buildUserObject(u);
				state.cachedUser = built;
				return built;
			}
		} catch (e) {}
		return state.cachedUser;
	}

	function extractQuestImages(q) {
		const urls = [];
		const pushAsset = (val) => {
			if (!val || typeof val !== "string") return;
			if (val.startsWith("http")) {
				urls.push(val);
				return;
			}
			const clean = val.replace(/^\//, "");
			if (clean.startsWith("quests/") || clean.startsWith("app-icons/") || clean.startsWith("app-assets/")) {
				urls.push("https://cdn.discordapp.com/" + clean);
			} else if (clean.startsWith(q.id + "/")) {
				urls.push("https://cdn.discordapp.com/quests/" + clean);
			} else {
				urls.push("https://cdn.discordapp.com/quests/" + q.id + "/" + clean);
				urls.push("https://cdn.discordapp.com/" + clean);
				if (!clean.includes(".")) {
					urls.push("https://cdn.discordapp.com/quests/" + q.id + "/" + clean + ".png");
					urls.push("https://cdn.discordapp.com/quests/" + q.id + "/" + clean + ".webp");
				}
			}
		};

		const assets = q.config?.assets || {};
		pushAsset(assets.gameTile);
		pushAsset(assets.logotype);

		const appId = q.config?.application?.id;
		const appIcon = q.config?.application?.icon;
		if (appId) {
			try {
				const appObj = stores.ApplicationStore?.getApplication?.(appId);
				if (appObj && typeof appObj.getIconURL === "function") {
					const iconUrl = appObj.getIconURL(128);
					if (iconUrl) urls.push(iconUrl);
				}
			} catch (e) {}
			if (appIcon) {
				urls.push("https://cdn.discordapp.com/app-icons/" + appId + "/" + appIcon + ".webp?size=128");
				urls.push("https://cdn.discordapp.com/app-icons/" + appId + "/" + appIcon + ".png?size=128");
			}
		}

		pushAsset(assets.questBarHero);
		pushAsset(assets.hero);

		const rewards = q.config?.rewardsConfig?.rewards || q.config?.rewards_config?.rewards || q.config?.rewards || [];
		for (const r of rewards) {
			if (r.asset) pushAsset(r.asset);
		}

		return [...new Set(urls)];
	}

	function extractRewardInfo(q) {
		const rewards = q.config?.rewardsConfig?.rewards || q.config?.rewards_config?.rewards || q.config?.rewards || [];
		let orbAmount = 0;
		let rewardName = "";
		let rewardType = "Предмет";

		for (const r of rewards) {
			const name = r.messages?.name || r.messages?.nameWithArticle || r.messages?.name_with_article || r.name || "";
			const qty = r.orbQuantity ?? r.orb_quantity ?? 0;
			if (r.type === 4 || (typeof qty === "number" && qty > 0)) {
				orbAmount += qty;
				rewardType = "Orbs";
				if (!rewardName) rewardName = name || (orbAmount + " Discord Orbs");
			} else {
				if (!rewardName && name) rewardName = name;
				if (r.type === 3) rewardType = "Украшение";
				else if (r.type === 5) rewardType = "Nitro";
				else if (r.type === 1 || r.type === 2) rewardType = "В игру";
			}
		}

		if (!rewardName) {
			rewardName = orbAmount > 0 ? (orbAmount + " Orbs") : "Награда квеста";
		}

		const uStatus = q.userStatus || q.user_status || {};
		return {
			name: rewardName,
			type: rewardType,
			orbs: orbAmount,
			claimed: Boolean(uStatus.claimedAt || uStatus.claimed_at || state.claimedIds.has(q.id)),
			claimedAt: uStatus.claimedAt || uStatus.claimed_at || null
		};
	}

	function getTaskInfo(q) {
		const taskConfig = q.config?.taskConfig ?? q.config?.taskConfigV2 ?? q.config?.task_config ?? q.config?.task_config_v2;
		if (!taskConfig || !taskConfig.tasks) return null;
		const taskName = supportedTasks.find(t => taskConfig.tasks[t] != null) || Object.keys(taskConfig.tasks)[0] || "UNKNOWN";
		const taskData = taskConfig.tasks[taskName] || { target: 0 };
		return { taskConfig, taskName, taskData };
	}

	function getAllRawQuests() {
		const map = new Map();
		if (state.apiQuestsCache && state.apiQuestsCache.length > 0) {
			for (const q of state.apiQuestsCache) map.set(q.id, q);
		}
		if (stores.QuestsStore && stores.QuestsStore.quests && stores.QuestsStore.quests.size > 0) {
			for (const q of stores.QuestsStore.quests.values()) {
				if (!map.has(q.id)) map.set(q.id, q);
			}
		}
		return [...map.values()];
	}

	function parseQuests() {
		const rawList = getAllRawQuests();
		const list = [];
		for (const q of rawList) {
			const info = getTaskInfo(q);
			if (!info) continue;
			const { taskName, taskData } = info;
			const secondsNeeded = taskData.target || 0;
			const uStatus = q.userStatus || q.user_status || {};
			const storeDone = Math.floor(uStatus.progress?.[taskName]?.value ?? (uStatus.streamProgressSeconds ?? uStatus.stream_progress_seconds ?? 0));
			const liveDone = state.liveProgress[q.id] || 0;
			const secondsDone = Math.max(storeDone, liveDone);
			const expiresRaw = q.config?.expiresAt || q.config?.expires_at;
			const expired = expiresRaw ? (new Date(expiresRaw).getTime() <= Date.now()) : false;
			const completed = Boolean(uStatus.completedAt || uStatus.completed_at);
			const completedAt = uStatus.completedAt || uStatus.completed_at || null;
			const enrolled = Boolean(uStatus.enrolledAt || uStatus.enrolled_at);

			if (expired && !completed) continue;

			const isExternalAchievement = taskName === "ACHIEVEMENT_IN_ACTIVITY" || taskName === "ACHIEVEMENT_IN_GAME";

			list.push({
				id: q.id,
				name: q.config?.messages?.questName || q.config?.messages?.quest_name || "Без названия",
				game: q.config?.application?.name || q.config?.messages?.gameTitle || q.config?.messages?.game_title || "Discord Quest",
				imageUrls: extractQuestImages(q),
				taskType: taskName,
				isStepTask: isExternalAchievement,
				isExternal: isExternalAchievement,
				supported: supportedTasks.includes(taskName),
				enrolled: enrolled,
				completed: completed,
				completedAt: completedAt,
				claiming: state.claimingIds.has(q.id),
				claimError: state.claimErrors[q.id] || null,
				enrollFailed: state.failedEnrollIds.has(q.id),
				secondsDone: completed ? secondsNeeded : Math.min(secondsDone, secondsNeeded),
				secondsNeeded: secondsNeeded,
				percent: completed ? 100 : (secondsNeeded > 0 ? Math.min(100, Math.floor((secondsDone / secondsNeeded) * 100)) : 0),
				expiresAt: expiresRaw,
				reward: extractRewardInfo(q)
			});
		}
		return list;
	}

	async function enrollQuest(questId, questName) {
		if (state.enrollingIds.has(questId)) return false;
		state.enrollingIds.add(questId);
		try {
			const res = await discordRequest("POST", "/quests/" + questId + "/enroll", {
				location: 11,
				is_targeted: false
			});
			state.failedEnrollIds.delete(questId);
			if (res && typeof res === "object") {
				const idx = state.apiQuestsCache.findIndex(x => x.id === questId);
				if (idx !== -1) {
					state.apiQuestsCache[idx].user_status = res;
					state.apiQuestsCache[idx].userStatus = res;
				}
			}
			addLog("Принят квест: «" + questName + "»", "ok");
			await refreshQuestsFromApi(true);
			return true;
		} catch (e) {
			if (checkAndTriggerCaptcha(e, "enroll (" + questName + ")")) return false;
			const msg = (e?.body?.message || e?.message || "").toLowerCase();
			if (e?.status === 403 || msg.includes("region") || msg.includes("ineligible") || msg.includes("country")) {
				state.failedEnrollIds.add(questId);
			}
			addLog("Не удалось принять «" + questName + "»: " + formatErr(e), "warn");
			return false;
		} finally {
			state.enrollingIds.delete(questId);
		}
	}

	async function claimQuestReward(quest) {
		if (!quest || !quest.id) return false;
		const uStatus = quest.userStatus || quest.user_status || {};
		const isCompleted = Boolean(uStatus.completedAt || uStatus.completed_at);
		const isClaimed = Boolean(uStatus.claimedAt || uStatus.claimed_at || state.claimedIds.has(quest.id));

		if (!isCompleted || isClaimed || state.claimingIds.has(quest.id)) return false;

		state.claimingIds.add(quest.id);
		delete state.claimErrors[quest.id];
		const qName = quest.config?.messages?.questName || quest.config?.messages?.quest_name || quest.id;

		try {
			const cfgPlatforms = quest.config?.rewardsConfig?.platforms || quest.config?.rewards_config?.platforms || [];
			const candidatePlatforms = [];
			if (Array.isArray(cfgPlatforms)) {
				for (const p of cfgPlatforms) {
					if (typeof p === "number" && !candidatePlatforms.includes(p)) candidatePlatforms.push(p);
				}
			}
			for (const p of [0, 1, 2, 3, 4]) {
				if (!candidatePlatforms.includes(p)) candidatePlatforms.push(p);
			}

			let res = null;
			let lastErr = null;
			for (const plat of candidatePlatforms) {
				try {
					res = await discordRequest("POST", "/quests/" + quest.id + "/claim-reward", {
						platform: plat,
						location: 11
					});
					lastErr = null;
					break;
				} catch (err) {
					lastErr = err;
					if (checkAndTriggerCaptcha(err, "забор награды «" + qName + "»")) break;
					if (err?.status !== 400) break;
				}
			}

			if (lastErr) throw lastErr;

			state.claimedIds.add(quest.id);
			delete state.claimErrors[quest.id];
			if (res && typeof res === "object") {
				const idx = state.apiQuestsCache.findIndex(x => x.id === quest.id);
				if (idx !== -1) {
					state.apiQuestsCache[idx].user_status = res;
					state.apiQuestsCache[idx].userStatus = res;
				}
			}
			addLog("Награда получена: «" + qName + "»", "ok");
			await refreshBalance(true);
			await refreshQuestsFromApi(true);
			return true;
		} catch (e) {
			const errText = formatErr(e);
			state.claimErrors[quest.id] = errText;
			if (checkAndTriggerCaptcha(e, "забор награды «" + qName + "»")) {
				tryTriggerNativeClaimInDiscordUI();
			} else {
				addLog("Не удалось забрать награду «" + qName + "»: " + errText, "warn");
			}
			return false;
		} finally {
			state.claimingIds.delete(quest.id);
		}
	}

	async function claimAllCompleted() {
		await refreshQuestsFromApi(true);
		const rawList = getAllRawQuests();
		let count = 0;
		for (const q of rawList) {
			if (state.captchaRequired) break;
			const uStatus = q.userStatus || q.user_status || {};
			const isCompleted = Boolean(uStatus.completedAt || uStatus.completed_at);
			const isClaimed = Boolean(uStatus.claimedAt || uStatus.claimed_at || state.claimedIds.has(q.id));
			if (isCompleted && !isClaimed) {
				const ok = await claimQuestReward(q);
				if (ok) {
					count++;
					await new Promise(r => setTimeout(r, 450));
				}
			}
		}
		return count;
	}

	async function waitForEnrollment(questId, timeoutMs = 2500) {
		const started = Date.now();
		while (Date.now() - started < timeoutMs) {
			const q = getAllRawQuests().find(x => x.id === questId);
			const uStatus = q?.userStatus || q?.user_status;
			if (q && (uStatus?.enrolledAt || uStatus?.enrolled_at)) return q;
			await new Promise(r => setTimeout(r, 250));
		}
		return getAllRawQuests().find(x => x.id === questId);
	}

	async function enrollAllAvailable(ignorePreviousFails = false) {
		if (ignorePreviousFails) state.failedEnrollIds.clear();
		const rawList = getAllRawQuests();
		let count = 0;
		for (const q of rawList) {
			if (state.captchaRequired) break;
			const info = getTaskInfo(q);
			if (!info) continue;
			const hasSupported = supportedTasks.includes(info.taskName);
			const expiresRaw = q.config?.expiresAt || q.config?.expires_at;
			const expired = expiresRaw ? (new Date(expiresRaw).getTime() <= Date.now()) : false;
			const uStatus = q.userStatus || q.user_status || {};
			const completed = Boolean(uStatus.completedAt || uStatus.completed_at);
			const enrolled = Boolean(uStatus.enrolledAt || uStatus.enrolled_at);

			if (!enrolled && !completed && !expired && hasSupported && !state.failedEnrollIds.has(q.id)) {
				const qName = q.config?.messages?.questName || q.config?.messages?.quest_name || q.id;
				const ok = await enrollQuest(q.id, qName);
				if (ok) {
					count++;
					await new Promise(r => setTimeout(r, 400));
				}
			}
		}
		return count;
	}

	function runCleanup() {
		while (state.cleanupFns.length > 0) {
			const fn = state.cleanupFns.pop();
			try { fn(); } catch (e) {}
		}
	}

	function stopInternal(silent) {
		state.runToken++;
		state.abort = true;
		state.isRunning = false;
		state.currentQuestId = null;
		runCleanup();
		if (!silent) addLog("Выполнение остановлено пользователем.", "warn");
	}

	function getTaskPriority(taskName) {
		if (taskName === "WATCH_VIDEO" || taskName === "WATCH_VIDEO_ON_MOBILE") return 1;
		if (taskName === "PLAY_ACTIVITY") return 2;
		if (taskName === "PLAY_ON_DESKTOP") return 3;
		if (taskName === "STREAM_ON_DESKTOP") return 4;
		return 5;
	}

	function collectEligibleQueue() {
		const items = getAllRawQuests().filter(x => {
			const info = getTaskInfo(x);
			const uStatus = x.userStatus || x.user_status || {};
			const expiresRaw = x.config?.expiresAt || x.config?.expires_at;
			const validTime = expiresRaw ? (new Date(expiresRaw).getTime() > Date.now()) : true;
			return (uStatus.enrolledAt || uStatus.enrolled_at) &&
				!(uStatus.completedAt || uStatus.completed_at) &&
				validTime &&
				info && supportedTasks.includes(info.taskName);
		});

		items.sort((a, b) => {
			const iA = getTaskInfo(a);
			const iB = getTaskInfo(b);
			const pA = getTaskPriority(iA.taskName);
			const pB = getTaskPriority(iB.taskName);
			if (pA !== pB) return pA - pB;
			return (iA.taskData?.target || 0) - (iB.taskData?.target || 0);
		});
		return items;
	}

	async function waitWhileCaptcha(token) {
		while (state.captchaRequired && !state.abort && state.runToken === token) {
			await new Promise(r => setTimeout(r, 1200));
		}
	}

	function executeQuest(quest, token) {
		return new Promise((resolve) => {
			const uStatus = quest?.userStatus || quest?.user_status || {};
			if (state.abort || state.runToken !== token || !quest || uStatus.completedAt || uStatus.completed_at) {
				resolve();
				return;
			}

			state.currentQuestId = quest.id;
			const pid = Math.floor(Math.random() * 30000) + 1000;
			const questName = quest.config?.messages?.questName || quest.config?.messages?.quest_name || quest.id;
			const { taskName, taskData } = getTaskInfo(quest);
			const applicationId = quest.config?.application?.id ?? taskData.applications?.[0]?.id;
			const secondsNeeded = taskData.target;
			let secondsDone = Math.floor(uStatus.progress?.[taskName]?.value ?? 0);
			state.liveProgress[quest.id] = secondsDone;

			const finish = async () => {
				if (state.runToken === token) {
					await refreshQuestsFromApi(true);
					if (state.autoClaim) {
						const latest = getAllRawQuests().find(x => x.id === quest.id) || quest;
						await claimQuestReward(latest);
					}
					await refreshBalance(true);
				}
				resolve();
			};

			if (taskName === "WATCH_VIDEO" || taskName === "WATCH_VIDEO_ON_MOBILE") {
				const speed = 6;
				const enrolledRaw = uStatus.enrolledAt || uStatus.enrolled_at;
				const enrolledAt = enrolledRaw ? new Date(enrolledRaw).getTime() : Date.now();
				let completed = false;
				addLog("Видео-квест: «" + questName + "» (" + secondsNeeded + " сек)", "run");

				(async () => {
					try {
						while (!state.abort && state.runToken === token) {
							await waitWhileCaptcha(token);
							if (state.abort || state.runToken !== token) return resolve();

							const remaining = Math.min(speed, secondsNeeded - secondsDone);
							await new Promise(r => setTimeout(r, Math.max(1, remaining) * 1000));
							if (state.abort || state.runToken !== token) return resolve();

							const maxAllowed = Math.floor((Date.now() - enrolledAt) / 1000) + 8;
							const nextTarget = Math.min(secondsNeeded, secondsDone + speed);
							const sendTimestamp = Math.min(secondsNeeded, maxAllowed, nextTarget + Math.random() * 0.3);

							if (sendTimestamp <= secondsDone && secondsDone < secondsNeeded) {
								await new Promise(r => setTimeout(r, 2000));
								continue;
							}

							const body = await discordRequest("POST", "/quests/" + quest.id + "/video-progress", {
								timestamp: sendTimestamp
							});

							completed = body?.completed_at != null;
							const serverVal = Math.floor(body?.progress?.[taskName]?.value ?? nextTarget);
							secondsDone = Math.min(secondsNeeded, Math.max(nextTarget, serverVal));
							state.liveProgress[quest.id] = secondsDone;

							if (completed || secondsDone >= secondsNeeded) break;
						}

						if (state.abort || state.runToken !== token) return resolve();

						if (!completed) {
							await discordRequest("POST", "/quests/" + quest.id + "/video-progress", {
								timestamp: secondsNeeded
							});
						}
						state.liveProgress[quest.id] = secondsNeeded;
						addLog("Выполнено: «" + questName + "»", "ok");
						await finish();
					} catch (err) {
						addLog("Ошибка видео «" + questName + "»: " + formatErr(err), "err");
						resolve();
					}
				})();

			} else if (taskName === "PLAY_ON_DESKTOP") {
				(async () => {
					let resolved = false;
					const safeResolve = () => {
						if (!resolved) {
							resolved = true;
							resolve();
						}
					};

					if (stores.RunningGameStore && stores.FluxDispatcher && applicationId) {
						try {
							const apps = await discordRequest("GET", "/applications/public?application_ids=" + applicationId);
							const appData = Array.isArray(apps) ? apps[0] : null;
							if (appData && !state.abort && state.runToken === token) {
								const exeName = appData.executables?.find(x => x.os === "win32")?.name?.replace(">", "") ?? appData.name.replace(/[\/\\:*?"<>|]/g, "");
								const fakeGame = {
									cmdLine: "C:\\Program Files\\" + appData.name + "\\" + exeName,
									exeName: exeName,
									exePath: "c:/program files/" + appData.name.toLowerCase() + "/" + exeName,
									hidden: false,
									isLauncher: false,
									id: applicationId,
									name: appData.name,
									pid: pid,
									pidPath: [pid],
									processName: appData.name,
									start: Date.now()
								};

								const realGames = stores.RunningGameStore.getRunningGames();
								const fakeGames = [fakeGame];
								const realGetRunningGames = stores.RunningGameStore.getRunningGames;
								const realGetGameForPID = stores.RunningGameStore.getGameForPID;

								stores.RunningGameStore.getRunningGames = () => fakeGames;
								stores.RunningGameStore.getGameForPID = (p) => fakeGames.find(x => x.pid === p);
								stores.FluxDispatcher.dispatch({ type: "RUNNING_GAMES_CHANGE", removed: realGames, added: [fakeGame], games: fakeGames });

								const restoreGame = () => {
									try {
										stores.RunningGameStore.getRunningGames = realGetRunningGames;
										stores.RunningGameStore.getGameForPID = realGetGameForPID;
										stores.FluxDispatcher.dispatch({ type: "RUNNING_GAMES_CHANGE", removed: [fakeGame], added: [], games: realGames });
										stores.FluxDispatcher.unsubscribe("QUESTS_SEND_HEARTBEAT_SUCCESS", fn);
									} catch (e) {}
								};

								const fn = data => {
									const st = data?.userStatus || data?.user_status || {};
									let progress = quest.config?.configVersion === 1
										? (st.streamProgressSeconds ?? st.stream_progress_seconds ?? 0)
										: Math.floor(st.progress?.PLAY_ON_DESKTOP?.value ?? 0);
									if (progress > (state.liveProgress[quest.id] || 0)) {
										state.liveProgress[quest.id] = progress;
									}
									if (progress >= secondsNeeded || state.runToken !== token) {
										restoreGame();
										if (progress >= secondsNeeded) {
											addLog("Выполнено: «" + questName + "»", "ok");
											finish().then(safeResolve);
										} else {
											safeResolve();
										}
									}
								};

								state.cleanupFns.push(restoreGame);
								stores.FluxDispatcher.subscribe("QUESTS_SEND_HEARTBEAT_SUCCESS", fn);
							}
						} catch (e) {}
					}

					addLog("Игра «" + questName + "» запущена (~" + Math.ceil((secondsNeeded - secondsDone) / 60) + " мин)", "run");

					try {
						while (!state.abort && state.runToken === token && !resolved) {
							await waitWhileCaptcha(token);
							if (state.abort || state.runToken !== token || resolved) break;

							const hbBody = applicationId
								? { application_id: applicationId, terminal: false }
								: { stream_key: "call:0:1", terminal: false };

							const resBody = await discordRequest("POST", "/quests/" + quest.id + "/heartbeat", hbBody);
							const prog = Math.floor(resBody?.progress?.PLAY_ON_DESKTOP?.value ?? 0);
							if (prog > (state.liveProgress[quest.id] || 0)) {
								state.liveProgress[quest.id] = prog;
							}
							if (prog >= secondsNeeded || resBody?.completed_at != null) {
								await discordRequest("POST", "/quests/" + quest.id + "/heartbeat", {
									...hbBody,
									terminal: true
								}).catch(() => {});
								runCleanup();
								addLog("Выполнено: «" + questName + "»", "ok");
								await finish();
								return safeResolve();
							}
							await new Promise(r => setTimeout(r, 20000));
						}
						safeResolve();
					} catch (err) {
						if (!resolved) {
							addLog("Ожидание тика клиента для «" + questName + "»...", "info");
						}
					}
				})();

			} else if (taskName === "STREAM_ON_DESKTOP") {
				if (!stores.ApplicationStreamingStore || !stores.FluxDispatcher) {
					addLog("Модуль стрима недоступен для «" + questName + "»", "err");
					return resolve();
				}
				const realFunc = stores.ApplicationStreamingStore.getStreamerActiveStreamMetadata;
				stores.ApplicationStreamingStore.getStreamerActiveStreamMetadata = () => ({
					id: applicationId,
					pid: pid,
					sourceName: null
				});

				const restoreStream = () => {
					stores.ApplicationStreamingStore.getStreamerActiveStreamMetadata = realFunc;
					stores.FluxDispatcher.unsubscribe("QUESTS_SEND_HEARTBEAT_SUCCESS", fn);
				};

				const fn = data => {
					const st = data?.userStatus || data?.user_status || {};
					let progress = quest.config?.configVersion === 1
						? (st.streamProgressSeconds ?? st.stream_progress_seconds ?? 0)
						: Math.floor(st.progress?.STREAM_ON_DESKTOP?.value ?? 0);
					state.liveProgress[quest.id] = progress;

					if (progress >= secondsNeeded || state.runToken !== token) {
						restoreStream();
						if (progress >= secondsNeeded) {
							addLog("Выполнено: «" + questName + "»", "ok");
							finish();
						} else {
							resolve();
						}
					}
				};

				state.cleanupFns.push(restoreStream);
				stores.FluxDispatcher.subscribe("QUESTS_SEND_HEARTBEAT_SUCCESS", fn);
				addLog("Стрим «" + questName + "»: включи демку экрана в войсе (нужен 1+ человек).", "run");

			} else if (taskName === "PLAY_ACTIVITY") {
				const dmId = stores.ChannelStore?.getSortedPrivateChannels?.()[0]?.id;
				const guildWithVoice = Object.values(stores.GuildChannelStore?.getAllGuilds?.() || {}).find(x => x != null && x.VOCAL && x.VOCAL.length > 0);
				const channelId = dmId ?? guildWithVoice?.VOCAL?.[0]?.channel?.id ?? "0";
				const streamKey = "call:" + channelId + ":1";
				addLog("Активность: «" + questName + "»", "run");

				(async () => {
					try {
						while (!state.abort && state.runToken === token) {
							await waitWhileCaptcha(token);
							if (state.abort || state.runToken !== token) return resolve();

							const body = await discordRequest("POST", "/quests/" + quest.id + "/heartbeat", {
								stream_key: streamKey,
								terminal: false
							});
							const progress = Math.floor(body?.progress?.PLAY_ACTIVITY?.value ?? 0);
							state.liveProgress[quest.id] = progress;

							if (progress >= secondsNeeded || body?.completed_at != null) {
								await discordRequest("POST", "/quests/" + quest.id + "/heartbeat", {
									stream_key: streamKey,
									terminal: true
								});
								addLog("Выполнено: «" + questName + "»", "ok");
								return await finish();
							}

							await new Promise(r => setTimeout(r, 20000));
						}
						resolve();
					} catch (err) {
						addLog("Ошибка активности «" + questName + "»: " + formatErr(err), "err");
						resolve();
					}
				})();
			} else {
				resolve();
			}
		});
	}

	async function runSingleBg(questId, token) {
		try {
			await refreshQuestsFromApi(true);
			let quest = getAllRawQuests().find(x => x.id === questId);
			if (!quest) {
				addLog("Квест не найден.", "err");
				return;
			}

			const uStatus = quest.userStatus || quest.user_status || {};
			if (!(uStatus.enrolledAt || uStatus.enrolled_at)) {
				const qName = quest.config?.messages?.questName || quest.config?.messages?.quest_name || questId;
				const ok = await enrollQuest(questId, qName);
				if (!ok || state.runToken !== token) return;
				quest = await waitForEnrollment(questId, 2500);
			}

			await executeQuest(quest, token);
		} finally {
			if (state.runToken === token) {
				state.isRunning = false;
				state.currentQuestId = null;
			}
		}
	}

	async function runAllBg(token) {
		try {
			await refreshQuestsFromApi(true);
			const enrolledCount = await enrollAllAvailable(true);
			if (enrolledCount > 0) {
				await new Promise(r => setTimeout(r, 600));
			}

			const doneSet = new Set();
			while (!state.abort && state.runToken === token) {
				const queue = collectEligibleQueue().filter(q => !doneSet.has(q.id));
				if (queue.length === 0) {
					if (state.autoClaim) await claimAllCompleted();
					addLog("Все доступные задания выполнены!", "ok");
					break;
				}
				const nextQuest = queue[0];
				doneSet.add(nextQuest.id);
				await executeQuest(nextQuest, token);
			}
		} finally {
			if (state.runToken === token) {
				state.isRunning = false;
				state.currentQuestId = null;
			}
		}
	}

	function getState() {
		ensureModules();
		readStoreBalance();
		const earned = (typeof state.orbBalance === "number" && typeof state.initialOrbBalance === "number")
			? Math.max(0, state.orbBalance - state.initialOrbBalance)
			: 0;
		const userObj = getUserInfo();
		return {
			isRunning: state.isRunning,
			autoEnroll: state.autoEnroll,
			autoStart: state.autoStart,
			autoClaim: state.autoClaim,
			captchaRequired: state.captchaRequired || isCaptchaModalVisibleInDOM(),
			captchaInfo: state.captchaInfo,
			currentQuestId: state.currentQuestId,
			orbBalance: state.orbBalance,
			earnedOrbs: earned,
			user: userObj,
			userReady: Boolean(userObj && userObj.id),
			initError: state.initError,
			logs: state.logs,
			quests: parseQuests()
		};
	}

	async function tick() {
		if (state.isTicking) return;
		if (!ensureModules()) return;
		state.isTicking = true;
		try {
			await refreshQuestsFromApi(false);
			await refreshBalance(false);
			if (state.autoClaim && !state.captchaRequired) {
				await claimAllCompleted();
			}
			if (state.autoEnroll && !state.initError && !state.captchaRequired) {
				const newlyEnrolled = await enrollAllAvailable(false);
				if (newlyEnrolled > 0 && state.autoStart && !state.isRunning) {
					controller.startAll();
				}
			}
			if (state.autoStart && !state.isRunning && !state.initError && !state.captchaRequired) {
				const eligible = collectEligibleQueue();
				if (eligible.length > 0) {
					controller.startAll();
				}
			}
		} finally {
			state.isTicking = false;
		}
	}

	const controller = {
		_isV11: true,
		startAll: function() {
			if (!ensureModules() || state.initError) {
				addLog("Ошибка: " + (state.initError || "Discord еще загружается"), "err");
				return JSON.stringify(getState());
			}
			stopInternal(true);
			const token = ++state.runToken;
			state.abort = false;
			state.isRunning = true;
			addLog("Запущено выполнение всех доступных квестов.", "run");
			runAllBg(token);
			return JSON.stringify(getState());
		},
		startOne: function(questId) {
			if (!ensureModules() || state.initError) {
				addLog("Ошибка: " + (state.initError || "Discord еще загружается"), "err");
				return JSON.stringify(getState());
			}
			stopInternal(true);
			const token = ++state.runToken;
			state.abort = false;
			state.isRunning = true;
			state.currentQuestId = questId;
			const q = getAllRawQuests().find(x => x.id === questId);
			const qName = q?.config?.messages?.questName || q?.config?.messages?.quest_name || questId;
			addLog("Запуск квеста: «" + qName + "»", "run");
			runSingleBg(questId, token);
			return JSON.stringify(getState());
		},
		stop: function() {
			stopInternal(false);
			return JSON.stringify(getState());
		},
		enrollNow: function() {
			if (!ensureModules()) return JSON.stringify(getState());
			addLog("Проверка и принятие новых квестов...", "info");
			enrollAllAvailable(true).then((cnt) => {
				if (cnt === 0) addLog("Новых непринятых квестов нет.", "info");
			});
			return JSON.stringify(getState());
		},
		claimAll: function() {
			if (!ensureModules()) return JSON.stringify(getState());
			addLog("Запускаем сбор всех доступных наград...", "run");
			claimAllCompleted().then((cnt) => {
				if (cnt > 0) addLog("Собрано наград: " + cnt, "ok");
				else if (!state.captchaRequired) addLog("Готовых к сбору наград без капчи не найдено.", "info");
			});
			return JSON.stringify(getState());
		},
		claimOne: function(questId) {
			if (!ensureModules()) return JSON.stringify(getState());
			const q = getAllRawQuests().find(x => x.id === questId);
			if (q) {
				claimQuestReward(q);
			}
			return JSON.stringify(getState());
		},
		clearCaptcha: function() {
			state.captchaRequired = false;
			state.captchaInfo = null;
			addLog("Проверка на бота подтверждена, продолжаем работу...", "ok");
			refreshQuestsFromApi(true).then(() => tick());
			return JSON.stringify(getState());
		},
		setAutoClaim: function(autoClaim) {
			if (typeof autoClaim === "boolean") {
				state.autoClaim = autoClaim;
				saveBool("kqt_auto_claim", autoClaim);
				addLog("Автосбор наград: " + (autoClaim ? "включён" : "выключен"), "info");
				if (autoClaim) {
					claimAllCompleted();
				}
			}
			return JSON.stringify(getState());
		},
		setSettings: function(autoEnroll, autoStart) {
			if (typeof autoEnroll === "boolean") {
				state.autoEnroll = autoEnroll;
				saveBool("kqt_auto_enroll", autoEnroll);
				addLog("Автопринятие: " + (autoEnroll ? "включено" : "выключено"), "info");
			}
			if (typeof autoStart === "boolean") {
				state.autoStart = autoStart;
				saveBool("kqt_auto_start", autoStart);
				addLog("Автозапуск: " + (autoStart ? "включён" : "выключен"), "info");
			}
			tick();
			return JSON.stringify(getState());
		},
		getState: getState
	};

	["__questTracker", "__questTrackerV2", "__questTrackerV3", "__questTrackerV4", "__questTrackerV5", "__questTrackerV6", "__questTrackerV7", "__questTrackerV8", "__questTrackerV9", "__questTrackerV10", "__questTrackerV11"].forEach((key) => {
		window[key] = controller;
	});

	ensureModules();
	window.__questTrackerV11Timer = setInterval(tick, 4000);
	return JSON.stringify(getState());
})();