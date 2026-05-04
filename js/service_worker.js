// Выводим в консоль информацию о запуске service_worker.js
console.log('service_worker.js loaded');

const DOWNLOAD_DELAY_MS = 3000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
const DOWNLOAD_HISTORY_KEY = 'appYa_download_history';
const DOWNLOAD_JOB_KEY = 'appYa_download_job';
const DOWNLOAD_ALARM_NAME = 'appYa_download_queue_resume';
const DOWNLOAD_MAX_RETRIES = 3;
const DOWNLOAD_RETRY_BASE_DELAY_MS = 5000;
const DOWNLOAD_RECOVERY_DELAY_MS = 30000;
const TRACK_FETCH_TIMEOUT_MS = 25 * 60 * 1000;


const appService = {
    saveToStorage(key, value) {
        return chrome.storage.local.set({ [key]: value });
    },
    getFromStorage(key) {
        return chrome.storage.local.get(key);
    }
};

const badgeManager = {
    colors: [
        '#FF5733', // Красный
        '#33FF57', // Зеленый
        '#3357FF', // Синий
        '#FF33A1', // Розовый
        '#FFBD33', // Оранжевый
        '#33FFF4', // Голубой
        '#B333FF', // Фиолетовый
        '#33FFA1', // Бирюзовый
        '#FFA133', // Желтый
        '#A133FF', // Лиловый
        '#33A1FF', // Лазурный
        '#FFA1A1'  // Розовый
    ],
    usedColors: [], // Добавляем массив использованных цветов
    resetColors() {
        this.usedColors = [];
    },
    getRandomColor() {
        if (this.usedColors.length === this.colors.length) {
            this.resetColors();
        }
        const availableColors = this.colors.filter(color => !this.usedColors.includes(color));
        const randomColor = availableColors[Math.floor(Math.random() * availableColors.length)];
        this.usedColors.push(randomColor);
        return randomColor;
    },
    updateBadge(count, bg) {
        chrome.action.setBadgeText({ text: count > 0 ? count.toString() : "" });
        chrome.action.setBadgeBackgroundColor({ color: bg });
    }
};

const downloadManager = {
    activeJobPromise: null,

    enqueueDownloadTracks(message) {
        return this.startDownloadJob(message);
    },

    async startDownloadJob(message) {
        const existingJob = await this.getDownloadJob();

        if (existingJob?.status === 'running') {
            if (message?.tabId) {
                existingJob.tabId = message.tabId;
                await this.saveDownloadJob(existingJob);
            }

            console.log('Очередь уже выполняется, повторный запуск проигнорирован:', existingJob.id);
            return this.runQueue();
        }

        const job = await this.createDownloadJob(message);
        await this.saveDownloadJob(job);

        return this.runQueue();
    },

    async createDownloadJob(message) {
        let { tabId, playlistName, trackIds } = message;
        trackIds = Array.isArray(trackIds) ? trackIds.map((trackId) => String(trackId).trim()).filter(Boolean) : [];

        // Ждём результат get
        const settings = await chrome.storage.local.get('app_setting');

        // Получаем путь из результата
        const downloadFolder = settings?.app_setting?.downloadFolder || 'music';
        playlistName = downloadFolder + '/' + playlistName;

        const now = new Date().toISOString();

        return {
            id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
            tabId: tabId,
            playlistName: playlistName,
            trackIds: trackIds,
            currentIndex: 0,
            status: 'running',
            stats: {
                total: trackIds.length,
                downloaded: 0,
                skipped: 0,
                failed: 0
            },
            attempts: {},
            failed: {},
            activeDownload: null,
            badgeColor: badgeManager.getRandomColor(),
            createdAt: now,
            updatedAt: now
        };
    },

    async runQueue() {
        if (this.activeJobPromise) {
            return this.activeJobPromise;
        }

        this.activeJobPromise = this.processQueue().finally(() => {
            this.activeJobPromise = null;
        });

        return this.activeJobPromise;
    },

    async resumePendingJob() {
        const job = await this.getDownloadJob();

        if (job?.status === 'running') {
            return this.runQueue();
        }

        return null;
    },

    async processQueue() {
        let job = await this.getDownloadJob();

        if (!job || job.status !== 'running') {
            this.clearRecoveryAlarm();
            return;
        }

        this.scheduleRecoveryAlarm();

        while (job && job.status === 'running' && job.currentIndex < job.trackIds.length) {
            job = await this.processCurrentTrack(job);
            await this.saveDownloadJob(job);

            if (job.currentIndex < job.trackIds.length) {
                this.scheduleRecoveryAlarm();
                await this.delay(DOWNLOAD_DELAY_MS);
            }

            job = await this.getDownloadJob();
        }

        if (job?.status === 'running') {
            job.status = 'completed';
            job.completedAt = new Date().toISOString();
            await this.saveDownloadJob(job);
        }

        this.clearRecoveryAlarm();
        badgeManager.updateBadge(0, job?.badgeColor || '#33FF57');
    },

    async processCurrentTrack(job) {
        job = await this.recoverActiveDownload(job);

        if (job.currentIndex >= job.trackIds.length) {
            return job;
        }

        const rawTrackId = job.trackIds[job.currentIndex];
        let trackId;

        try {
            trackId = this.normalizeTrackId(rawTrackId);
        } catch (error) {
            return this.markTrackFailed(job, rawTrackId, error, true);
        }

        if (await this.isTrackAlreadyDownloaded(trackId, job.playlistName)) {
            job.stats.skipped += 1;
            delete job.attempts[trackId];
            delete job.failed[trackId];
            return this.advanceJob(job);
        }

        try {
            const inputData = await this.fetchTrackData(job.tabId, trackId);

            if (!inputData?.download) {
                throw new Error('Не получена ссылка на файл');
            }

            const result = await this.downloadFile(inputData, job.playlistName, trackId, job.tabId, job);

            if (result.skipped) {
                job.stats.skipped += 1;
            } else {
                job.stats.downloaded += 1;
            }

            job.activeDownload = null;
            delete job.attempts[trackId];
            delete job.failed[trackId];

            return this.advanceJob(job);
        } catch (error) {
            return this.retryOrFailTrack(job, trackId, error);
        }
    },

    normalizeTrackId(trackId) {
        const normalizedTrackId = String(trackId).trim();

        if (!/^\d+$/.test(normalizedTrackId)) {
            throw new Error(`Некорректный trackId: ${trackId}`);
        }

        return normalizedTrackId;
    },

    async fetchTrackData(tabId, trackId) {
        const results = await this.withTimeout(chrome.scripting.executeScript({
            target: { tabId: tabId },
            func: async (id) => {
                if (typeof appYa === 'undefined' || typeof appYa.fetchFileInfoOne !== 'function') {
                    throw new Error('appYa.fetchFileInfoOne недоступен');
                }

                return appYa.fetchFileInfoOne(id);
            },
            args: [trackId],
            world: "MAIN",
        }), TRACK_FETCH_TIMEOUT_MS, `Таймаут получения данных трека ${trackId}`);

        const rawResult = results?.[0]?.result;

        if (!rawResult) {
            return null;
        }

        return JSON.parse(rawResult);
    },

    async downloadFile(inputData, playlistName, trackId, tabId, job) {
        const fileName = this.buildFileName(inputData, playlistName);

        try {
            if (await this.isAlreadyDownloaded(fileName, trackId, playlistName)) {
                console.log('Файл уже скачан, пропускаем:', fileName);
                return { skipped: true, fileName };
            }

            const downloadId = await this.startDownload(inputData.download, fileName);
            job.activeDownload = {
                downloadId: downloadId,
                fileName: fileName,
                trackId: trackId,
                playlistName: playlistName,
                blobUrl: inputData.download,
                startedAt: new Date().toISOString()
            };
            await this.saveDownloadJob(job);

            await this.waitForDownload(downloadId);
            const downloadItem = await this.getDownloadItem(downloadId);
            await this.markDownloaded(fileName, trackId, playlistName, downloadItem?.filename);

            return { skipped: false, fileName, downloadId };
        } finally {
            await this.revokeBlobUrl(tabId, inputData.download);
        }
    },

    async recoverActiveDownload(job) {
        const activeDownload = job.activeDownload;

        if (!activeDownload?.downloadId) {
            return job;
        }

        try {
            const downloadItem = await this.getDownloadItem(activeDownload.downloadId);

            if (downloadItem?.state === 'complete') {
                await this.markDownloaded(
                    activeDownload.fileName,
                    activeDownload.trackId,
                    activeDownload.playlistName,
                    downloadItem.filename
                );
                await this.revokeBlobUrl(job.tabId, activeDownload.blobUrl);
                job.stats.downloaded += 1;
                delete job.attempts[activeDownload.trackId];
                delete job.failed[activeDownload.trackId];
                job.activeDownload = null;
                return this.advanceJob(job);
            }

            if (downloadItem?.state === 'in_progress') {
                await this.waitForDownload(activeDownload.downloadId);
                return this.recoverActiveDownload(job);
            }

            await this.revokeBlobUrl(job.tabId, activeDownload.blobUrl);
            job.activeDownload = null;
            return job;
        } catch (error) {
            console.warn('Не удалось восстановить активную загрузку:', error);
            await this.revokeBlobUrl(job.tabId, activeDownload.blobUrl);
            job.activeDownload = null;
            return job;
        }
    },

    async retryOrFailTrack(job, trackId, error) {
        job.activeDownload = null;
        const attempts = (job.attempts[trackId] || 0) + 1;
        job.attempts[trackId] = attempts;
        job.lastError = {
            trackId: trackId,
            message: this.getErrorMessage(error),
            at: new Date().toISOString()
        };

        await this.saveDownloadJob(job);

        if (attempts < DOWNLOAD_MAX_RETRIES) {
            const retryDelay = this.getRetryDelay(attempts);
            console.warn(`Повтор ${attempts}/${DOWNLOAD_MAX_RETRIES} для трека ${trackId} через ${retryDelay} мс`, error);
            await this.delay(retryDelay);
            const refreshedJob = await this.getDownloadJob();

            if (!refreshedJob || refreshedJob.status !== 'running') {
                return job;
            }

            return this.processCurrentTrack(refreshedJob);
        }

        return this.markTrackFailed(job, trackId, error, true);
    },

    markTrackFailed(job, trackId, error, shouldAdvance) {
        const normalizedTrackId = String(trackId || 'unknown');

        job.failed[normalizedTrackId] = {
            message: this.getErrorMessage(error),
            attempts: job.attempts[normalizedTrackId] || DOWNLOAD_MAX_RETRIES,
            at: new Date().toISOString()
        };
        job.stats.failed += 1;
        delete job.attempts[normalizedTrackId];
        job.activeDownload = null;

        if (shouldAdvance) {
            return this.advanceJob(job);
        }

        return job;
    },

    advanceJob(job) {
        job.currentIndex += 1;
        this.updateJobBadge(job);
        return job;
    },

    updateJobBadge(job) {
        const remainingCount = Math.max(job.trackIds.length - job.currentIndex, 0);
        badgeManager.updateBadge(remainingCount, job.badgeColor || '#33FF57');
    },

    getRetryDelay(attempt) {
        return DOWNLOAD_RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1);
    },

    getErrorMessage(error) {
        return error?.message || String(error);
    },

    withTimeout(promise, timeoutMs, message) {
        let timeoutId;

        const timeout = new Promise((resolve, reject) => {
            timeoutId = setTimeout(() => reject(new Error(message)), timeoutMs);
        });

        return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
    },

    buildFileName(inputData, playlistName) {
        const trackInfo = inputData?.trackinfo || {};
        const artists = Array.isArray(trackInfo.artists)
            ? trackInfo.artists.map((item) => item.name).filter(Boolean).join(', ')
            : 'Unknown artist';
        const title = trackInfo.title || `track-${trackInfo.id || 'unknown'}`;
        const safePlaylistName = this.sanitizePath(playlistName, 'music');

        return `${safePlaylistName}/${this.escapeFileName(artists)} - ${this.escapeFileName(title)}.mp3`;
    },

    escapeFileName(fileName) {
        return String(fileName || 'unknown').replace(/[\\/:*?"<>|]/g, '_').trim() || 'unknown';
    },

    sanitizePath(path, fallback) {
        const safePath = String(path || fallback)
            .split(/[\\/]+/)
            .map((part) => this.escapeFileName(part))
            .filter((part) => part && part !== '.' && part !== '..')
            .join('/');

        return safePath || fallback;
    },

    delay(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    },

    async isAlreadyDownloaded(fileName, trackId, playlistName) {
        const normalizedFileName = this.normalizeRelativePath(fileName);
        const normalizedTrackId = String(trackId || '');
        const downloadHistory = await this.getDownloadHistory();
        const scopedTrackKey = this.getScopedTrackKey(normalizedTrackId, playlistName);
        const downloadedTrackFileName = downloadHistory.scopedTracks[scopedTrackKey];

        if (downloadedTrackFileName) {
            return true;
        }

        const downloadedFile = downloadHistory.files[normalizedFileName];

        if (downloadedFile) {
            if (!normalizedTrackId || !downloadedFile.trackId || String(downloadedFile.trackId) === normalizedTrackId) {
                return true;
            }

            return false;
        }

        if (await this.existsInChromeDownloadHistory(normalizedFileName)) {
            await this.markDownloaded(fileName, trackId, playlistName);
            return true;
        }

        return false;
    },

    async isTrackAlreadyDownloaded(trackId, playlistName) {
        const downloadHistory = await this.getDownloadHistory();
        return Boolean(downloadHistory.scopedTracks[this.getScopedTrackKey(trackId, playlistName)]);
    },

    getScopedTrackKey(trackId, playlistName) {
        const normalizedPlaylistName = this.normalizeRelativePath(this.sanitizePath(playlistName, 'music'));
        return `${normalizedPlaylistName}::${String(trackId || '')}`;
    },

    normalizeDownloadHistory(downloadHistory) {
        if (downloadHistory?.files && downloadHistory?.tracks && downloadHistory?.scopedTracks) {
            return downloadHistory;
        }

        const files = downloadHistory?.files || downloadHistory || {};
        const tracks = downloadHistory?.tracks || {};
        const scopedTracks = downloadHistory?.scopedTracks || {};

        for (const [fileName, record] of Object.entries(files)) {
            if (record?.trackId) {
                tracks[String(record.trackId)] = fileName;
                scopedTracks[this.getScopedTrackKey(record.trackId, record.playlistName || 'music')] = fileName;
            }
        }

        return { files, tracks, scopedTracks };
    },

    async getDownloadHistory() {
        const data = await chrome.storage.local.get(DOWNLOAD_HISTORY_KEY);
        return this.normalizeDownloadHistory(data?.[DOWNLOAD_HISTORY_KEY] || {});
    },

    async markDownloaded(fileName, trackId, playlistName, actualFilename) {
        const normalizedFileName = this.normalizeRelativePath(fileName);
        const downloadHistory = await this.getDownloadHistory();

        downloadHistory.files[normalizedFileName] = {
            trackId: trackId,
            playlistName: playlistName,
            requestedFilename: normalizedFileName,
            actualFilename: actualFilename || null,
            savedAt: new Date().toISOString()
        };

        if (trackId) {
            downloadHistory.tracks[String(trackId)] = normalizedFileName;
            downloadHistory.scopedTracks[this.getScopedTrackKey(trackId, playlistName)] = normalizedFileName;
        }

        await chrome.storage.local.set({ [DOWNLOAD_HISTORY_KEY]: downloadHistory });
    },

    async getDownloadJob() {
        const data = await chrome.storage.local.get(DOWNLOAD_JOB_KEY);
        return data?.[DOWNLOAD_JOB_KEY] || null;
    },

    async saveDownloadJob(job) {
        if (!job) {
            return;
        }

        job.updatedAt = new Date().toISOString();
        this.updateJobBadge(job);
        await chrome.storage.local.set({ [DOWNLOAD_JOB_KEY]: job });
    },

    scheduleRecoveryAlarm() {
        if (!chrome.alarms?.create) {
            return;
        }

        chrome.alarms.create(DOWNLOAD_ALARM_NAME, {
            when: Date.now() + DOWNLOAD_RECOVERY_DELAY_MS
        });
    },

    clearRecoveryAlarm() {
        if (!chrome.alarms?.clear) {
            return;
        }

        chrome.alarms.clear(DOWNLOAD_ALARM_NAME);
    },

    normalizeRelativePath(fileName) {
        return String(fileName).replace(/\\/g, '/');
    },

    escapeRegExp(value) {
        return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    },

    async existsInChromeDownloadHistory(normalizedFileName) {
        const filenameRegex = `${this.escapeRegExp(normalizedFileName).replace(/\//g, '[/\\\\]')}$`;
        const items = await this.searchDownloads({
            filenameRegex: filenameRegex,
            state: 'complete',
            exists: true,
            limit: 1
        });

        return items.length > 0;
    },

    startDownload(url, fileName) {
        return new Promise((resolve, reject) => {
            chrome.downloads.download({
                url: url,
                filename: fileName,
                saveAs: false,
                conflictAction: 'uniquify'
            }, (downloadId) => {
                if (chrome.runtime.lastError) {
                    reject(new Error(chrome.runtime.lastError.message));
                    return;
                }

                resolve(downloadId);
            });
        });
    },

    waitForDownload(downloadId) {
        return new Promise((resolve, reject) => {
            let completed = false;
            let timeoutId;

            const listener = (delta) => {
                if (delta.id !== downloadId || !delta.state) {
                    return;
                }

                if (delta.state.current === 'complete') {
                    settle();
                }

                if (delta.state.current === 'interrupted') {
                    const errorMessage = delta.error?.current ? `: ${delta.error.current}` : '';
                    settle(new Error(`Загрузка прервана${errorMessage}`));
                }
            };

            const cleanup = () => {
                clearTimeout(timeoutId);
                chrome.downloads.onChanged.removeListener(listener);
            };

            const settle = (error) => {
                if (completed) {
                    return;
                }

                completed = true;
                cleanup();

                if (error) {
                    reject(error);
                } else {
                    resolve();
                }
            };

            chrome.downloads.onChanged.addListener(listener);
            timeoutId = setTimeout(() => {
                settle(new Error(`Таймаут загрузки ${downloadId}`));
            }, DOWNLOAD_TIMEOUT_MS);

            this.searchDownloads({ id: downloadId }).then((items) => {
                const currentItem = items[0];

                if (currentItem?.state === 'complete') {
                    settle();
                }

                if (currentItem?.state === 'interrupted') {
                    settle(new Error(`Загрузка прервана: ${currentItem.error || 'unknown'}`));
                }
            }).catch(settle);
        });
    },

    searchDownloads(query) {
        return new Promise((resolve, reject) => {
            chrome.downloads.search(query, (items) => {
                if (chrome.runtime.lastError) {
                    reject(new Error(chrome.runtime.lastError.message));
                    return;
                }

                resolve(items || []);
            });
        });
    },

    async getDownloadItem(downloadId) {
        const items = await this.searchDownloads({ id: downloadId, limit: 1 });
        return items[0] || null;
    },

    async revokeBlobUrl(tabId, url) {
        if (!url || !String(url).startsWith('blob:')) {
            return;
        }

        try {
            await chrome.scripting.executeScript({
                target: { tabId: tabId },
                func: (blobUrl) => URL.revokeObjectURL(blobUrl),
                args: [url],
                world: "MAIN",
            });
        } catch (error) {
            console.warn('Не удалось освободить blob URL:', error);
        }
    }
};


const worker = {
    globalCount: 0,
    onMessage(message, sender, sendResponse) {
        if (message.action === "inject_parser") {
            sendResponse({ success: true, message: 'parser.js OK', tabId: sender.tab.id });
            chrome.scripting.executeScript({
                target: { tabId: sender.tab.id },
                files: ["html/bs5/browser-id3-writer.6.0.0.mjs", "js/parser.js"],
                world: "MAIN"
            }).then(() => {
                chrome.scripting.executeScript({
                    target: { tabId: sender.tab.id },
                    func: () => {
                        if (typeof appYa !== 'undefined' && typeof appYa.init === 'function') {
                            appYa.init();
                        }
                    },
                    world: "MAIN"
                }).then(() => {
                    appService.saveToStorage('appYa_tabID', sender.tab.id);
                }).catch(console.error);
            }).catch(console.error);

            return true;
        }

        if (message.action === "send_localStorage") {
            sendResponse({ success: true, data: message.data });
            if (message.data && !message.data.appYa_token) {
                appService.saveToStorage('appYa_db', { appYa_token: false });
            }
            appService.saveToStorage('appYa_db', message.data).then(() => {

                //console.log("Данные localStorage успешно сохранены:", { appYa_db: message.data });
            }).catch(console.error);
            return true;
        }

        if (message.action === "download_Tracks") {
            console.log('download_Tracks', message);
            sendResponse({ download_Tracks: message });
            downloadManager.enqueueDownloadTracks(message).catch((error) => {
                console.error('Ошибка очереди загрузки:', error);
            });
            return true;
        }
    }
};

// Слушатель сообщений
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    return worker.onMessage(message, sender, sendResponse);
});

if (chrome.alarms?.onAlarm) {
    chrome.alarms.onAlarm.addListener((alarm) => {
        if (alarm.name === DOWNLOAD_ALARM_NAME) {
            downloadManager.resumePendingJob().catch((error) => {
                console.error('Ошибка восстановления очереди загрузки:', error);
            });
        }
    });
}

if (chrome.runtime?.onStartup) {
    chrome.runtime.onStartup.addListener(() => {
        downloadManager.resumePendingJob().catch((error) => {
            console.error('Ошибка восстановления очереди при запуске браузера:', error);
        });
    });
}

downloadManager.resumePendingJob().catch((error) => {
    console.error('Ошибка автоматического восстановления очереди:', error);
});
