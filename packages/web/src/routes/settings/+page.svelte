<script>
  import { onMount, onDestroy } from 'svelte'
  import { t } from '$lib/i18n.js'
  import { fetchConfig, saveConfig, fetchCredentialStatus, fetchDetectedTools, importKelivoBackup, notifySettingsUpdated, refreshExchangeRate, fetchSyncStatus, triggerSync, fetchCloudSyncStatus } from '$lib/api.js'
  import { displayCurrency, exchangeRate } from '$lib/stores.js'
  import { splitSettingsSources } from '$lib/settings-sources.js'
  import { githubConnection } from '$lib/api.js'
  import { ChevronRight, Sliders, Database, Cloud } from 'lucide-svelte'

  let activeSection = 'general'
  let loading = true
  let loadError = null
  let disposed = false
  let generalSavedTimer = null
  let syncSavedTimer = null

  // Unified form state for General + Data + Currency
  let general = {
    device: '', weekStart: 1, refreshInterval: '', pricingSyncInterval: '',
    retentionDays: '',
    displayCurrency: 'USD', exchangeRate: '',
  }
  let detectedTools = []
  let showNotFound = false
  let currentPlatform = ''
  let currentHostname = ''
  let kelivoFileInput
  let kelivoImporting = false
  let kelivoImportError = ''
  let kelivoImportedCount = null
  let kelivoAddedCount = null
  let kelivoImportWarnings = []

  const PLATFORM_LABEL = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }

  $: sourceGroups = splitSettingsSources(detectedTools)
  $: manualImportTools = sourceGroups.manualImportTools
  $: activeTools = sourceGroups.activeDetectedTools
  $: notFoundTools = sourceGroups.notFoundDetectedTools

  // Sync targets and write-only credential replacements
  let syncData = { backend: '', repo: '', bucket: '', prefix: '', endpoint: '', region: 'auto' }
  let cloudLoggedIn = false
  let autoSyncEnabled = false
  let syncIntervalMinutes = '30'

  // Sync status
  let syncStatusData = null
  let syncRunning = false
  let cloudSyncAvailable = true
  let cloudAccountUrl = 'https://github.com/Fiveo9/aiusage#aiusage-cloud'
  let syncPollTimer = null
  let syncStatusRequest = null

  // The status is the one the server reports for the configured target: it
  // already selects it, and only it knows the target key (`s3:<bucket>` plus
  // the prefix and endpoint, `github:<repo>` plus the branch). Rebuilding the
  // key here from the form never matched a custom configuration and hid a
  // sync that had run — see settings-sync-status.test.ts.

  // GitHub credential state
  let ghToken = ''
  let ghTokenVisible = false
  let ghTokenIsSet = false
  let ghAppIsSet = false
  let ghConnection = null
  let ghRepositories = []
  let ghBusy = false
  let ghTimer = null
  let ghEpoch = 0

  async function connectGitHub() {
    if (disposed || ghBusy) return
    ghBusy = true; syncError = ''
    try {
      await cancelGitHub()
      if (disposed) return
      const epoch = ghEpoch
      const connection = await githubConnection('start')
      if (disposed || epoch !== ghEpoch) {
        if (connection?.sessionId) await githubConnection('cancel', { sessionId: connection.sessionId }).catch(() => {})
        return
      }
      ghConnection = connection
      ghTimer = setTimeout(pollGitHub, 5000)
    } catch (e) { if (!disposed) syncError = e.message }
    finally { if (!disposed) ghBusy = false }
  }

  async function pollGitHub() {
    const connection = ghConnection
    if (disposed || !connection) return
    try {
      const result = await githubConnection('poll', { sessionId: connection.sessionId })
      if (disposed || ghConnection !== connection) return
      if (result.status === 'pending') ghTimer = setTimeout(pollGitHub, 5000)
      else {
        ghConnection = { ...connection, login: result.login }
        await refreshGitHubRepositories()
      }
    } catch (e) {
      if (disposed || ghConnection !== connection) return
      syncError = e.message; await cancelGitHub()
    }
  }

  async function refreshGitHubRepositories() {
    const connection = ghConnection
    if (disposed || !connection) return
    ghBusy = true
    try {
      const result = await githubConnection('repositories', { sessionId: connection.sessionId })
      if (disposed || ghConnection !== connection) return
      ghRepositories = result.repositories
    } catch (e) { if (!disposed && ghConnection === connection) syncError = e.message }
    finally { if (!disposed) ghBusy = false }
  }

  async function selectGitHubRepository(repo) {
    const connection = ghConnection
    if (disposed || !connection || ghBusy) return
    const confirmedSnapshot = JSON.parse(savedSyncSnapshot || syncSnapshot())
    ghBusy = true; syncError = ''
    try {
      await githubConnection('connect', { sessionId: connection.sessionId, repo })
      if (disposed || ghConnection !== connection) return
      syncData.repo = repo; ghAppIsSet = true; ghToken = ''; ghTokenIsSet = false
      prevRepo = repo
      // This receipt confirms the target, not unrelated automatic-sync drafts.
      savedSyncSnapshot = JSON.stringify({ ...confirmedSnapshot, repo: repo.trim(), ghTokenPending: false })
      ghConnection = null; ghRepositories = []
      notifySettingsUpdated()
    } catch (e) { if (!disposed) syncError = e.message }
    finally { if (!disposed) ghBusy = false }
  }

  async function cancelGitHub() {
    ghEpoch += 1
    clearTimeout(ghTimer)
    ghTimer = null
    const connection = ghConnection
    ghConnection = null; ghRepositories = []
    if (connection) await githubConnection('cancel', { sessionId: connection.sessionId }).catch(() => {})
  }

  // S3 credential state — two separate credentials required by sync.ts
  let s3AkidValue = ''
  let s3AkidVisible = false
  let s3AkidIsSet = false
  let s3SakValue = ''
  let s3SakVisible = false
  let s3SakIsSet = false

  // Clear pending replacements when the sync target changes
  let prevBackend = ''
  let prevRepo = ''
  let prevBucket = ''

  let effectiveDeviceName = ''

  // Exchange rate cache
  let cachedRate = 0.137 // CNY→USD, internal direction
  let cachedRateFetchedAt = null
  let rateRefreshing = false

  $: cachedRateUsdToCny = cachedRate ? (1 / cachedRate).toFixed(2) : ''
  $: rateLastUpdated = cachedRateFetchedAt
    ? new Date(cachedRateFetchedAt).toLocaleString()
    : null
  $: kelivoTool = detectedTools.find(tool => tool.sourceKey === 'kelivo')
  $: kelivoLastImportedAt = typeof kelivoTool?.lastImportedAt === 'number'
    ? new Date(kelivoTool.lastImportedAt)
    : null
  $: kelivoStatus = kelivoLastImportedAt
    ? `${$t('settings.lastImported')} ${kelivoLastImportedAt.toLocaleString()}`
    : $t('settings.neverImported')

  // Per-section save state
  let generalSaving = false; let generalError = ''; let generalSaved = false
  let syncSaving = false;    let syncError = '';    let syncSaved = false
  let savedSyncSnapshot = ''
  $: syncDirty = JSON.stringify({
    backend: syncData.backend || '',
    repo: syncData.repo.trim(),
    bucket: syncData.bucket.trim(),
    prefix: syncData.prefix.trim(),
    endpoint: syncData.endpoint.trim(),
    region: syncData.region.trim(),
    autoSyncEnabled,
    syncIntervalMinutes: autoSyncEnabled ? String(syncIntervalMinutes) : '',
    ghTokenPending: Boolean(ghToken),
    s3AkidPending: Boolean(s3AkidValue),
    s3SakPending: Boolean(s3SakValue),
  }) !== savedSyncSnapshot

  async function loadCredentialStatus() {
    const target = { ...syncData }
    ghAppIsSet = false; ghTokenIsSet = false; s3AkidIsSet = false; s3SakIsSet = false
    try {
      const status = await fetchCredentialStatus(target)
      if (disposed || target.backend !== syncData.backend || target.repo !== syncData.repo || target.bucket !== syncData.bucket) return
      applyCredentialStatus(status)
    } catch (e) {
      if (!disposed) syncError = e instanceof Error ? e.message : 'Failed to load credential status'
    }
  }

  function applyCredentialStatus(status) {
    ghAppIsSet = Boolean(status.githubApp)
    ghTokenIsSet = Boolean(status.githubToken)
    s3AkidIsSet = Boolean(status.s3AccessKeyId)
    s3SakIsSet = Boolean(status.s3SecretAccessKey)
  }

  function syncSnapshot() {
    return JSON.stringify({
      backend: syncData.backend || '',
      repo: syncData.repo.trim(),
      bucket: syncData.bucket.trim(),
      prefix: syncData.prefix.trim(),
      endpoint: syncData.endpoint.trim(),
      region: syncData.region.trim(),
      autoSyncEnabled,
      syncIntervalMinutes: autoSyncEnabled ? String(syncIntervalMinutes) : '',
      ghTokenPending: Boolean(ghToken),
      s3AkidPending: Boolean(s3AkidValue),
      s3SakPending: Boolean(s3SakValue),
    })
  }

  function resetAllCredentialState() {
    ghToken = ''; ghTokenVisible = false; ghTokenIsSet = false
    s3AkidValue = ''; s3AkidVisible = false; s3AkidIsSet = false
    s3SakValue = ''; s3SakVisible = false; s3SakIsSet = false
  }

  function onBackendChange(event) {
    syncData.backend = event.currentTarget.value
    ghToken = ''; ghTokenVisible = false
    s3AkidValue = ''; s3AkidVisible = false
    s3SakValue = ''; s3SakVisible = false
    loadCredentialStatus()
    if (syncData.backend === 's3' && !syncData.region) syncData.region = 'auto'
    prevBackend = syncData.backend
    prevRepo = syncData.repo
    prevBucket = syncData.bucket
  }

  function onRepoChange(event) {
    syncData.repo = event.currentTarget.value
    if (syncData.repo !== prevRepo) {
      ghToken = ''; ghTokenVisible = false; ghTokenIsSet = false
      prevRepo = syncData.repo
      loadCredentialStatus()
    }
  }

  function onBucketChange(event) {
    syncData.bucket = event.currentTarget.value
    if (syncData.bucket !== prevBucket) {
      s3AkidValue = ''; s3AkidVisible = false; s3AkidIsSet = false
      s3SakValue = ''; s3SakVisible = false; s3SakIsSet = false
      prevBucket = syncData.bucket
      loadCredentialStatus()
    }
  }

  onMount(async () => {
    try {
      const [cfg, toolsResult] = await Promise.all([fetchConfig(), fetchDetectedTools()])
      if (disposed) return
      general = {
        device: cfg.device ?? '',
        weekStart: cfg.weekStart ?? 1,
        refreshInterval: cfg.refreshInterval != null ? String(cfg.refreshInterval) : '',
        pricingSyncInterval: cfg.pricingSyncInterval != null ? String(cfg.pricingSyncInterval) : '',
        retentionDays: cfg.retentionDays != null ? String(cfg.retentionDays) : '',
        displayCurrency: cfg.displayCurrency || 'USD',
        exchangeRate: cfg.exchangeRate ? (1 / cfg.exchangeRate).toFixed(4) : '',
      }
      detectedTools = toolsResult.tools ?? []
      currentPlatform = cfg.platform ?? ''
      currentHostname = cfg.hostname ?? ''
      syncData = {
        backend: cfg.sync?.backend ?? '',
        repo: cfg.sync?.repo ?? '',
        bucket: cfg.sync?.bucket ?? '',
        prefix: cfg.sync?.prefix ?? '',
        endpoint: cfg.sync?.endpoint ?? '',
        region: cfg.sync?.backend === 's3' ? (cfg.sync?.region ?? 'auto') : (cfg.sync?.region ?? ''),
      }
      prevBackend = syncData.backend
      prevRepo = syncData.repo
      prevBucket = syncData.bucket
      cloudLoggedIn = Boolean(cfg.loggedIn)

      const si = cfg.syncInterval
      if (si && si > 0) {
        autoSyncEnabled = true
        syncIntervalMinutes = String(Math.round(si / 60000))
      }

      applyCredentialStatus(cfg.credentialStatus ?? {})
      savedSyncSnapshot = syncSnapshot()

      effectiveDeviceName = cfg.device || currentHostname || 'hostname'

      if (cfg.exchangeRateCache?.CNY_USD) {
        cachedRate = cfg.exchangeRateCache.CNY_USD
        cachedRateFetchedAt = cfg.exchangeRateCache.fetchedAt
      }

      void loadSyncStatusData()
      if (cfg.siteUrl) {
        cloudAccountUrl = new URL('/settings#accounts', cfg.siteUrl).href
        fetchCloudSyncStatus(cfg.siteUrl).then(s => { if (!disposed) cloudSyncAvailable = s.enabled })
      }
    } catch (e) {
      if (!disposed) loadError = e instanceof Error ? e.message : 'Failed to load'
    } finally {
      if (!disposed) loading = false
    }
  })

  async function loadSyncStatusData() {
    if (disposed) return
    if (syncStatusRequest) return syncStatusRequest
    syncStatusRequest = (async () => {
      try {
        const data = await fetchSyncStatus()
        if (disposed) return
        syncStatusData = data.status
        syncRunning = Boolean(syncStatusData?.isRunning)
        if (syncRunning) startSyncPolling()
        else stopSyncPolling()
      } catch {
        if (!disposed) syncStatusData = null
      }
    })()
    try { await syncStatusRequest }
    finally { syncStatusRequest = null }
  }

  async function handleSyncFromSettings() {
    if (disposed || syncRunning) return
    syncRunning = true
    try {
      await triggerSync()
      if (disposed) return
      startSyncPolling()
    } catch {
      if (disposed) return
      syncRunning = false
      await loadSyncStatusData()
    }
  }

  function startSyncPolling() {
    if (disposed || syncPollTimer) return
    syncPollTimer = setInterval(() => { void loadSyncStatusData() }, 800)
  }

  function stopSyncPolling() {
    if (syncPollTimer) {
      clearInterval(syncPollTimer)
      syncPollTimer = null
    }
  }

  function formatSyncTime(ts, translate) {
    if (!ts) return translate('settings.syncNever')
    const d = new Date(ts)
    return d.toLocaleString()
  }

  async function saveGeneral() {
    if (disposed || generalSaving) return
    generalSaving = true; generalError = ''
    try {
      // Convert user-facing USD→CNY to internal CNY→USD
      const userRate = general.exchangeRate ? Number(general.exchangeRate) : 0
      const internalRate = userRate > 0 ? 1 / userRate : null

      await saveConfig({
        device: general.device || null,
        weekStart: Number(general.weekStart),
        refreshInterval: general.refreshInterval ? Number(general.refreshInterval) : null,
        pricingSyncInterval: general.pricingSyncInterval === '' ? null : Number(general.pricingSyncInterval),
        retentionDays: general.retentionDays ? Number(general.retentionDays) : null,
        displayCurrency: general.displayCurrency,
        exchangeRate: internalRate,
      })
      if (disposed) return
      notifySettingsUpdated({
        refreshInterval: general.refreshInterval ? Number(general.refreshInterval) : null,
        device: general.device || null,
      })
      effectiveDeviceName = general.device || currentHostname || 'hostname'
      displayCurrency.set(general.displayCurrency)
      if (internalRate) {
        exchangeRate.set(internalRate)
      } else {
        exchangeRate.set(cachedRate)
      }
      generalSaved = true
      clearTimeout(generalSavedTimer)
      generalSavedTimer = setTimeout(() => { generalSaved = false; generalSavedTimer = null }, 2000)
    } catch (e) {
      if (!disposed) generalError = e instanceof Error ? e.message : 'Save failed'
    } finally {
      if (!disposed) generalSaving = false
    }
  }

  async function saveSync() {
    if (disposed || syncSaving) return false
    syncSaving = true; syncError = ''
    try {
      syncData.repo = syncData.repo.trim()
      syncData.bucket = syncData.bucket.trim()
      syncData.prefix = syncData.prefix.trim()
      syncData.endpoint = syncData.endpoint.trim()
      syncData.region = syncData.region.trim()

      if (syncData.backend === 'github') {
        if (!syncData.repo) throw new Error($t('settings.syncRepoRequired'))
        if (!/^[^/\s]+\/[^/\s]+$/.test(syncData.repo)) throw new Error($t('settings.syncRepoInvalid'))
        if (!ghToken && !ghTokenIsSet && !ghAppIsSet) throw new Error($t('settings.syncGithubTokenRequired'))
      } else if (syncData.backend === 's3') {
        if (!syncData.bucket) throw new Error($t('settings.syncBucketRequired'))
        if (!s3AkidValue && !s3AkidIsSet) throw new Error($t('settings.syncS3AccessKeyRequired'))
        if (!s3SakValue && !s3SakIsSet) throw new Error($t('settings.syncS3SecretKeyRequired'))
      }

      // Build the sync config payload; credential storage keys stay on the server
      let syncPayload = null
      if (syncData.backend === 'cloud') {
        syncPayload = { backend: 'cloud' }
      } else if (syncData.backend === 'github' && syncData.repo) {
        syncPayload = {
          backend: 'github',
          repo: syncData.repo,
        }
      } else if (syncData.backend === 's3' && syncData.bucket) {
        syncPayload = {
          backend: 's3',
          bucket: syncData.bucket,
          prefix: syncData.prefix || '',
          endpoint: syncData.endpoint || '',
          region: syncData.region || 'auto',
        }
      }

      // Only newly entered values are sent to the server
      const credentials = {}
      if (syncData.backend === 'github' && syncData.repo && ghToken) {
        credentials.githubToken = ghToken
      }
      if (syncData.backend === 's3' && syncData.bucket) {
        if (s3AkidValue) credentials.s3AccessKeyId = s3AkidValue
        if (s3SakValue)  credentials.s3SecretAccessKey  = s3SakValue
      }

      const syncIntervalMs = autoSyncEnabled && syncIntervalMinutes
        ? Number(syncIntervalMinutes) * 60000
        : null

      const payload = { sync: syncPayload, syncInterval: syncIntervalMs }
      if (Object.keys(credentials).length > 0) payload.syncCredentials = credentials

      await saveConfig(payload)
      if (disposed) return false

      // Update isSet flags and clear entered values (don't expose creds in memory longer than needed)
      if (syncData.backend === 'github') {
        if (ghToken) {
          ghAppIsSet = false
          ghTokenIsSet = true; ghToken = ''; ghTokenVisible = false
        }
      } else if (syncData.backend === 's3') {
        if (s3AkidValue) {
          s3AkidIsSet = true; s3AkidValue = ''; s3AkidVisible = false
        }
        if (s3SakValue) {
          s3SakIsSet  = true; s3SakValue  = ''; s3SakVisible  = false
        }
      }

      prevBackend = syncData.backend
      prevRepo    = syncData.repo
      prevBucket  = syncData.bucket

      savedSyncSnapshot = syncSnapshot()
      syncSaved = true
      clearTimeout(syncSavedTimer)
      syncSavedTimer = setTimeout(() => { syncSaved = false; syncSavedTimer = null }, 2000)
      await loadSyncStatusData()
      return true
    } catch (e) {
      if (!disposed) syncError = e instanceof Error ? e.message : 'Save failed'
      return false
    } finally {
      if (!disposed) syncSaving = false
    }
  }

  async function handleRefreshRate() {
    if (disposed || rateRefreshing) return
    rateRefreshing = true
    try {
      const result = await refreshExchangeRate()
      if (disposed) return
      cachedRate = result.rate
      cachedRateFetchedAt = result.fetchedAt
      // Update store if no manual override
      if (!general.exchangeRate) {
        exchangeRate.set(result.rate)
      }
    } catch (e) {
      if (!disposed) generalError = e instanceof Error ? e.message : 'Refresh failed'
    } finally {
      if (!disposed) rateRefreshing = false
    }
  }

  function triggerKelivoImport() {
    kelivoImportError = ''
    kelivoFileInput?.click()
  }

  function mergeKelivoImportMetadata(tools, result) {
    if (typeof result?.lastImportedAt !== 'number') return tools
    return tools.map((tool) => tool.sourceKey === 'kelivo'
      ? { ...tool, lastImportedAt: result.lastImportedAt }
      : tool)
  }

  async function handleKelivoFileChange(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    const lowerName = file.name.toLowerCase()
    const accepted = lowerName === 'chats.json'
      || lowerName.endsWith('.zip')
      || lowerName.endsWith('.db')
      || lowerName.endsWith('.sqlite')
      || lowerName.endsWith('.sqlite3')
    if (!accepted) {
      kelivoImportError = $t('settings.kelivoInvalidFile')
      return
    }

    kelivoImporting = true
    kelivoImportError = ''
    kelivoImportedCount = null
    kelivoAddedCount = null
    kelivoImportWarnings = []
    try {
      const result = await importKelivoBackup(file)
      kelivoImportedCount = result.imported ?? 0
      kelivoAddedCount = result.added ?? null
      kelivoImportWarnings = Array.isArray(result.warnings) ? result.warnings : []
      let nextTools = detectedTools
      try {
        const toolsResult = await fetchDetectedTools()
        nextTools = toolsResult.tools ?? detectedTools
      } catch {}
      detectedTools = mergeKelivoImportMetadata(nextTools, result)
      notifySettingsUpdated({ importedTool: 'kelivo' })
    } catch (e) {
      kelivoImportError = e instanceof Error ? e.message : $t('settings.kelivoImportFailed')
    } finally {
      kelivoImporting = false
    }
  }

  // Visibility toggles apply only to a replacement typed into this form.
  function toggleGhToken() { ghTokenVisible = !ghTokenVisible }
  function toggleS3Akid() { s3AkidVisible = !s3AkidVisible }
  function toggleS3Sak() { s3SakVisible = !s3SakVisible }

  onDestroy(() => {
    disposed = true
    stopSyncPolling()
    clearTimeout(generalSavedTimer)
    clearTimeout(syncSavedTimer)
    void cancelGitHub()
  })

  function btnLabel(saving, saved, t_save, t_saved) {
    if (saving) return '...'
    if (saved) return t_saved
    return t_save
  }
</script>

<svelte:head>
  <title>{$t('settings.title')} — AIUsage</title>
</svelte:head>

<div class="page-header">
  <h1>{$t('settings.title')}</h1>
</div>

{#if loading}
  <div class="card">
    <div class="skeleton skeleton-line" style="width: 140px; margin-bottom: 1rem;"></div>
    <div class="skeleton" style="height: 160px;"></div>
  </div>
{:else if loadError}
  <div class="state-msg error">{loadError}</div>
{:else}
  <div class="settings-tabs-wrap">
    <div class="segmented settings-tabs" role="tablist" aria-label={$t('settings.title')}>
      <button
        type="button"
        role="tab"
        aria-selected={activeSection === 'general'}
        class="segmented-btn"
        class:active={activeSection === 'general'}
        on:click={() => { activeSection = 'general' }}
      >
        <Sliders size={13} strokeWidth={1.9} />
        <span>{$t('settings.tabGeneral')}</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeSection === 'sources'}
        class="segmented-btn"
        class:active={activeSection === 'sources'}
        on:click={() => { activeSection = 'sources' }}
      >
        <Database size={13} strokeWidth={1.9} />
        <span>{$t('settings.tabSources')}</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeSection === 'sync'}
        class="segmented-btn"
        class:active={activeSection === 'sync'}
        on:click={() => { activeSection = 'sync' }}
      >
        <Cloud size={13} strokeWidth={1.9} />
        <span>{$t('settings.tabSync')}</span>
      </button>
    </div>
  </div>

  <div class="sections">

    {#if activeSection === 'general'}
    <!-- General (merged: general + data + currency) -->
    <div class="card">
      <div class="group-title">{$t('settings.general')}</div>
      <div class="fields">
        <div class="field">
          <label class="field-label" for="field-device">{$t('settings.device')}</label>
          <input id="field-device" type="text" bind:value={general.device} class="field-input" placeholder={currentHostname || 'hostname'} />
          <div class="field-hint">{$t('settings.deviceHint')}</div>
        </div>
        <div class="field">
          <label class="field-label" for="field-week-start">{$t('settings.weekStart')}</label>
          <select id="field-week-start" bind:value={general.weekStart} class="field-input">
            <option value={0}>{$t('settings.weekStartSunday')}</option>
            <option value={1}>{$t('settings.weekStartMonday')}</option>
          </select>
        </div>
        <div class="field">
          <label class="field-label" for="field-refresh-interval">{$t('settings.refreshInterval')}</label>
          <input id="field-refresh-interval" type="number" bind:value={general.refreshInterval} class="field-input" placeholder="e.g. 30000" min="1000" />
        </div>
        <div class="field">
          <label class="field-label" for="field-pricing-sync-interval">{$t('settings.pricingSyncInterval')}</label>
          <select id="field-pricing-sync-interval" bind:value={general.pricingSyncInterval} class="field-input">
            <option value="">{$t('settings.pricingSyncDefault')}</option>
            <option value="43200000">{$t('settings.pricingSync12h')}</option>
            <option value="86400000">{$t('settings.pricingSync24h')}</option>
            <option value="604800000">{$t('settings.pricingSync7d')}</option>
            <option value="0">{$t('settings.pricingSyncOff')}</option>
            {#if general.pricingSyncInterval && !['43200000', '86400000', '604800000', '0'].includes(general.pricingSyncInterval)}
              <option value={general.pricingSyncInterval}>{Math.round(Number(general.pricingSyncInterval) / 60000)} {$t('settings.syncMinutes')}</option>
            {/if}
          </select>
          <div class="field-hint">{$t('settings.pricingSyncIntervalHint')}</div>
        </div>
        <div class="field">
          <label class="field-label" for="field-retention-days">{$t('settings.retentionDays')}</label>
          <input id="field-retention-days" type="number" bind:value={general.retentionDays} class="field-input" placeholder={$t('settings.retentionPlaceholder')} min="0" />
          <div class="field-hint">{$t('settings.retentionHint')}</div>
        </div>
        <div class="field">
          <label class="field-label" for="field-display-currency">{$t('settings.displayCurrency')}</label>
          <select id="field-display-currency" bind:value={general.displayCurrency} class="field-input">
            <option value="USD">USD ($)</option>
            <option value="CNY">CNY (¥)</option>
          </select>
        </div>
        {#if general.displayCurrency === 'CNY'}
          <div class="field">
            <label class="field-label" for="field-exchange-rate">
              {$t('settings.exchangeRate')} (1 USD = ? CNY)
            </label>
            <div class="rate-row">
              <input id="field-exchange-rate" type="number" step="0.01" min="0"
                bind:value={general.exchangeRate} class="field-input"
                placeholder="Auto: {cachedRateUsdToCny}" />
              <button type="button" class="btn-ghost" on:click={handleRefreshRate}
                disabled={rateRefreshing}>
                {rateRefreshing ? '...' : $t('settings.refreshRate')}
              </button>
            </div>
            <div class="field-hint">
              {$t('settings.exchangeRateHint')}
              {#if rateLastUpdated}
                <span class="rate-time">{$t('settings.rateLastUpdated')}: {rateLastUpdated}</span>
              {/if}
            </div>
          </div>
        {/if}
      </div>
      {#if generalError}<p class="section-error">{generalError}</p>{/if}
      <div class="section-footer">
        <button class="btn-save" class:saved={generalSaved} on:click={saveGeneral} disabled={generalSaving}>
          {btnLabel(generalSaving, generalSaved, $t('settings.save'), $t('settings.saved'))}
        </button>
      </div>
    </div>
    {:else if activeSection === 'sources'}

    <!-- Data Sources -->
    <div class="card">
      <div class="group-title-row">
        <span class="group-title">{$t('settings.dataSources')}</span>
        {#if currentPlatform}
          <span class="platform-badge">{PLATFORM_LABEL[currentPlatform] ?? currentPlatform}</span>
        {/if}
      </div>

      {#if manualImportTools.length}
        <div class="source-group">
          <div class="source-subtitle">{$t('settings.manualImports')}</div>
          <div class="field-hint">{$t('settings.manualImportsHint')}</div>
          <input class="file-input" type="file" accept=".zip,.json,.db,.sqlite,.sqlite3,application/zip,application/json,application/vnd.sqlite3,application/x-sqlite3" bind:this={kelivoFileInput} on:change={handleKelivoFileChange} />
          <div class="detected-tools-list">
            {#each manualImportTools as tool}
              <div class="detected-tool">
                <div class="detected-tool-header">
                  <span class="status-dot" class:green={tool.status === 'found'} class:gray={tool.status === 'not_found'}></span>
                  <span class="detected-tool-name">{tool.label}</span>
                  <span class="detected-tool-status">
                    {#if tool.sourceKey === 'kelivo'}
                      {kelivoStatus}
                    {:else}
                      {$t('settings.notConfigured')}
                    {/if}
                  </span>
                </div>
                {#if tool.sourceKey === 'kelivo'}
                  <div class="source-actions">
                    <button type="button" class="btn-ghost import-btn" on:click={triggerKelivoImport} disabled={kelivoImporting}>
                      {kelivoImporting ? '...' : $t('settings.importBackup')}
                    </button>
                    {#if kelivoImportedCount !== null}
                      <span class="source-result">
                        {$t('settings.imported')} {kelivoImportedCount} {$t('settings.records')}
                        {#if kelivoAddedCount !== null}
                          · {$t('settings.added')} {kelivoAddedCount} {$t('settings.records')}
                        {/if}
                      </span>
                    {/if}
                  </div>
                  {#if kelivoImportError}<p class="section-error compact">{kelivoImportError}</p>{/if}
                  {#if kelivoImportWarnings.length}
                    <div class="import-warning">
                      <span>{$t('settings.kelivoImportIncomplete')}</span>
                      {#each kelivoImportWarnings as warning}
                        <div>{warning}</div>
                      {/each}
                    </div>
                  {/if}
                {/if}
              </div>
            {/each}
          </div>
        </div>
      {/if}

      <div class="source-group">
        <div class="source-subtitle">{$t('settings.detectedTools')}</div>
        <div class="field-hint">{$t('settings.detectedToolsHint')}</div>
        <div class="detected-tools-list">
          {#each activeTools as tool}
            <div class="detected-tool">
              <div class="detected-tool-header">
                <span class="status-dot" class:green={tool.status === 'found'} class:yellow={tool.status === 'empty'}></span>
                <span class="detected-tool-name">{tool.label}</span>
                <span class="detected-tool-status">
                  {#if tool.status === 'found'}
                    {$t('settings.toolFound')} · {tool.fileCount} {$t('settings.toolFiles')}
                  {:else}
                    {$t('settings.toolEmpty')}
                  {/if}
                </span>
              </div>
              {#if tool.paths?.length}
                {#each tool.paths as path}
                  <div class="detected-tool-path">{path}</div>
                {/each}
              {:else if tool.path}
                <div class="detected-tool-path">{tool.path}</div>
              {/if}
            </div>
          {/each}
          {#if notFoundTools.length}
            <button class="not-found-toggle" on:click={() => showNotFound = !showNotFound}>
              <span class="not-found-chevron" class:open={showNotFound}>
                <ChevronRight size={13} strokeWidth={2} />
              </span>
              {$t('settings.toolNotFound')} ({notFoundTools.length})
            </button>
            {#if showNotFound}
              {#each notFoundTools as tool}
                <div class="detected-tool not-found">
                  <div class="detected-tool-header">
                    <span class="status-dot gray"></span>
                    <span class="detected-tool-name">{tool.label}</span>
                  </div>
                  {#if tool.path}
                    <div class="detected-tool-path">{tool.path}</div>
                  {/if}
                </div>
              {/each}
            {/if}
          {/if}
        </div>
      </div>
    </div>
    {:else}

    <!-- Sync -->
    <div class="card sync-card">
      <div class="group-title">{$t('settings.sync')}</div>
      <div class="fields">
        <div class="field full">
          <label class="field-label" for="field-sync-backend">{$t('settings.syncBackend')}</label>
          <select id="field-sync-backend" bind:value={syncData.backend} class="field-input" on:change={onBackendChange}>
            <option value="">{$t('settings.syncBackendNone')}</option>
            {#if cloudSyncAvailable}
              <option value="cloud">AIUsage Cloud</option>
            {/if}
            <option value="github">GitHub</option>
            <option value="s3">S3 / Compatible</option>
          </select>
          <div class="field-hint">
            {#if syncData.backend === 'cloud'}
              {$t('settings.syncBackendCloudDesc')}
            {:else if syncData.backend === 'github'}
              {$t('settings.syncBackendGithubDesc')}
            {:else if syncData.backend === 's3'}
              {$t('settings.syncBackendS3Desc')}
            {:else}
              {$t('settings.syncBackendNoneDesc')}
            {/if}
          </div>
        </div>

        {#if syncData.backend === 'cloud'}
          {#if !cloudSyncAvailable}
            <div class="field full">
              <div class="cloud-status">
                <span class="status-dot err"></span>
                <span>{$t('settings.cloudUnavailable')}</span>
              </div>
            </div>
          {:else}
          <div class="field full">
            <div class="cloud-setup">
              <div class="cloud-setup-title">{$t('settings.syncCloudSetup')}</div>
              <div class="cloud-steps">
                <div class="cloud-step">
                  <span class="cloud-step-num">1</span>
                  <div class="cloud-step-body">
                    <span class="cloud-step-label">
                      <a href={cloudAccountUrl} target="_blank" rel="noopener noreferrer" class="cloud-step-link">{$t('settings.syncCloudStep1')}</a>
                    </span>
                  </div>
                </div>
                <div class="cloud-step">
                  <span class="cloud-step-num">2</span>
                  <div class="cloud-step-body">
                    <span class="cloud-step-label">
                      <a href="https://github.com/Fiveo9/aiusage" target="_blank" rel="noopener noreferrer" class="cloud-step-link">{$t('settings.syncCloudStep2')}</a>
                    </span>
                  </div>
                </div>
              </div>
            </div>
            <div class="cloud-status" class:logged-in={cloudLoggedIn}>
              {#if cloudLoggedIn}
                <span class="status-dot ok"></span>
                <span>{$t('settings.cloudLoggedIn')}</span>
              {:else}
                <span class="status-dot"></span>
                <span>{$t('settings.cloudNotLoggedIn')}</span>
              {/if}
            </div>
          </div>
          {/if}
        {/if}

        {#if syncData.backend === 'github'}
          <div class="field full">
            <button type="button" class="btn-ghost" on:click={connectGitHub} disabled={ghBusy || !!ghConnection}>{$t('settings.connectGitHub')}</button>
            {#if ghAppIsSet}<p class="field-hint">{$t('settings.githubConnected')}</p>{/if}
            {#if ghConnection}
              {#if !ghConnection.login}
                <p><a href={ghConnection.verificationUrl} target="_blank" rel="noopener noreferrer">{$t('settings.githubVerify')}</a>: <strong>{ghConnection.userCode}</strong></p>
              {:else}
                <p>{ghConnection.login}</p>
                <a href={ghConnection.installUrl} target="_blank" rel="noopener noreferrer">{$t('settings.githubInstall')}</a>
                <button type="button" class="btn-ghost" on:click={refreshGitHubRepositories} disabled={ghBusy}>{$t('settings.githubRefresh')}</button>
                {#each ghRepositories as repository}
                  <button type="button" class="btn-ghost" on:click={() => selectGitHubRepository(repository.repo)} disabled={ghBusy}>{repository.repo}</button>
                {/each}
              {/if}
              <button type="button" class="btn-ghost" on:click={cancelGitHub}>{$t('settings.githubCancel')}</button>
            {/if}
          </div>
          <div class="field">
            <label class="field-label" for="field-sync-repo">{$t('settings.syncRepo')}</label>
            <input id="field-sync-repo" type="text" bind:value={syncData.repo} class="field-input mono"
              placeholder="owner/repo" on:input={onRepoChange} />
          </div>
          <details class="field full">
            <summary>{$t('settings.githubPatFallback')}</summary>
            <label class="field-label" for="field-gh-token">Fine-grained Personal Access Token</label>
            <div class="credential-row">
              <input id="field-gh-token" type={ghTokenVisible ? 'text' : 'password'}
                value={ghToken} on:input={e => ghToken = e.target.value}
                class="field-input mono" autocomplete="new-password"
                placeholder={ghTokenIsSet ? $t('settings.credentialSet') : $t('settings.credentialNotSet')} />
              <button type="button" class="btn-ghost" on:click={toggleGhToken}
                disabled={!ghToken}>
                {#if ghTokenVisible}{$t('settings.hideCredential')}{:else}{$t('settings.showCredential')}{/if}
              </button>
            </div>
          </details>
        {/if}

        {#if syncData.backend === 's3'}
          <div class="field">
            <label class="field-label" for="field-sync-bucket">{$t('settings.syncBucket')}</label>
            <input id="field-sync-bucket" type="text" bind:value={syncData.bucket} class="field-input mono"
              placeholder="my-bucket" on:input={onBucketChange} />
          </div>
          <div class="field">
            <label class="field-label" for="field-sync-prefix">{$t('settings.syncPrefix')}</label>
            <input id="field-sync-prefix" type="text" bind:value={syncData.prefix} class="field-input mono" placeholder="aiusage/" />
          </div>
          <div class="field">
            <label class="field-label" for="field-sync-endpoint">{$t('settings.syncEndpoint')}</label>
            <input id="field-sync-endpoint" type="text" bind:value={syncData.endpoint} class="field-input mono" placeholder="https://s3.amazonaws.com" />
          </div>
          <div class="field">
            <label class="field-label" for="field-sync-region">{$t('settings.syncRegion')}</label>
            <input id="field-sync-region" type="text" bind:value={syncData.region} class="field-input mono" placeholder="auto" />
          </div>
          <div class="field full">
            <label class="field-label" for="field-s3-akid">Access Key ID</label>
            <div class="credential-row">
              <input id="field-s3-akid" type={s3AkidVisible ? 'text' : 'password'}
                value={s3AkidValue} on:input={e => s3AkidValue = e.target.value}
                class="field-input mono" autocomplete="new-password"
                placeholder={s3AkidIsSet ? $t('settings.credentialSet') : $t('settings.credentialNotSet')} />
              <button type="button" class="btn-ghost" on:click={toggleS3Akid}
                disabled={!s3AkidValue}>
                {#if s3AkidVisible}{$t('settings.hideCredential')}{:else}{$t('settings.showCredential')}{/if}
              </button>
            </div>
          </div>
          <div class="field full">
            <label class="field-label" for="field-s3-sak">Secret Access Key</label>
            <div class="credential-row">
              <input id="field-s3-sak" type={s3SakVisible ? 'text' : 'password'}
                value={s3SakValue} on:input={e => s3SakValue = e.target.value}
                class="field-input mono" autocomplete="new-password"
                placeholder={s3SakIsSet ? $t('settings.credentialSet') : $t('settings.credentialNotSet')} />
              <button type="button" class="btn-ghost" on:click={toggleS3Sak}
                disabled={!s3SakValue}>
                {#if s3SakVisible}{$t('settings.hideCredential')}{:else}{$t('settings.showCredential')}{/if}
              </button>
            </div>
          </div>
        {/if}
        {#if syncData.backend}
          <div class="field full">
            <div class="auto-sync-toggle-row">
              <label class="toggle-row">
                <input type="checkbox" bind:checked={autoSyncEnabled} />
                <span class="switch" aria-hidden="true"></span>
                <span>
                  <strong>{$t('settings.autoSync')}</strong>
                </span>
              </label>
              {#if autoSyncEnabled}
                <label class="interval-control">
                  <span>{$t('settings.syncFrequency')}</span>
                  <select bind:value={syncIntervalMinutes}>
                    <option value="5">5 {$t('settings.syncMinutes')}</option>
                    <option value="15">15 {$t('settings.syncMinutes')}</option>
                    <option value="30">30 {$t('settings.syncMinutes')}</option>
                    <option value="60">1 {$t('settings.syncHour')}</option>
                    <option value="120">2 {$t('settings.syncHours')}</option>
                    <option value="360">6 {$t('settings.syncHours')}</option>
                    <option value="720">12 {$t('settings.syncHours')}</option>
                    <option value="1440">24 {$t('settings.syncHours')}</option>
                  </select>
                </label>
              {/if}
            </div>
          </div>
        {/if}
      </div>
      {#if syncError}<p class="section-error">{syncError}</p>{/if}
      <div class="section-footer">
        <button class="btn-save" class:saved={syncSaved} on:click={saveSync} disabled={syncSaving}>
          {btnLabel(syncSaving, syncSaved, $t('settings.save'), $t('settings.saved'))}
        </button>
      </div>

      {#if syncData.backend}
        <div class="sync-status-section">
          <div class="group-title">{$t('settings.syncStatus')}</div>
          <div class="sync-status-grid">
            <div class="sync-status-item">
              <span class="sync-status-label">{$t('settings.syncLastSync')}</span>
              <span class="sync-status-value numeric">{formatSyncTime(syncStatusData?.lastSyncAt, $t)}</span>
            </div>
            {#if syncStatusData?.nextSyncAt}
              <div class="sync-status-item">
                <span class="sync-status-label">{$t('settings.syncNextSync')}</span>
                <span class="sync-status-value numeric">{formatSyncTime(syncStatusData.nextSyncAt, $t)}</span>
              </div>
            {/if}
            <div class="sync-status-item">
              <span class="sync-status-label">{$t('settings.syncStatusLabel')}</span>
              <span class="sync-status-value" class:ok={syncStatusData?.lastSyncStatus === 'ok'} class:err={syncStatusData?.lastSyncStatus === 'failed'}>
                {#if syncRunning}
                  {syncStatusData?.phase ? $t(`sync.phase.${syncStatusData.phase}`) : $t('sync.syncing')}
                {:else if syncStatusData?.lastSyncStatus === 'ok'}
                  {$t('sync.complete')}
                {:else if syncStatusData?.lastSyncStatus}
                  {$t('sync.failed')}
                {:else}
                  —
                {/if}
              </span>
            </div>
            {#if syncStatusData?.lastSyncPulled != null && syncStatusData?.lastSyncStatus === 'ok'}
              <div class="sync-status-item">
                <span class="sync-status-label">{$t('settings.syncPulled')}</span>
                <span class="sync-status-value numeric">{syncStatusData.lastSyncPulled}</span>
              </div>
              <div class="sync-status-item">
                <span class="sync-status-label">{$t('settings.syncUploaded')}</span>
                <span class="sync-status-value numeric">{syncStatusData.lastSyncUploaded ?? 0}</span>
              </div>
            {/if}
            {#if syncStatusData?.lastSyncError && syncStatusData?.lastSyncStatus !== 'ok'}
              <div class="sync-status-item full">
                <span class="sync-status-label">{$t('settings.syncError')}</span>
                <span class="sync-status-value err">
                  {#if syncStatusData.lastSyncError.includes('CLOUD_SYNC_DISABLED') || syncStatusData.lastSyncError.includes('currently unavailable')}
                    {$t('settings.cloudUnavailable')}
                  {:else if syncStatusData.lastSyncError.includes('USER_CLOUD_BANNED') || syncStatusData.lastSyncError.includes('disabled by an administrator')}
                    {$t('settings.cloudBanned')}
                  {:else if syncStatusData.lastSyncError.includes('star') || syncStatusData.lastSyncError.includes('Star') || syncStatusData.lastSyncError.includes('STAR_REQUIRED')}
                    {$t('settings.syncStarRequired')}
                    <a href="https://github.com/Fiveo9/aiusage" target="_blank" rel="noopener noreferrer" class="cloud-step-link">{$t('settings.syncCloudStep2')}</a>
                  {:else if syncStatusData.lastSyncError.includes('bind') || syncStatusData.lastSyncError.includes('GitHub') || syncStatusData.lastSyncError.includes('GITHUB_BINDING')}
                    {$t('settings.syncGithubBindingRequired')}
                    <a href={cloudAccountUrl} target="_blank" rel="noopener noreferrer" class="cloud-step-link">{$t('settings.syncCloudStep1')}</a>
                  {:else}
                    {syncStatusData.lastSyncError}
                  {/if}
                </span>
              </div>
            {/if}
            {#if syncStatusData?.lastSyncDurationMs != null && syncStatusData?.lastSyncStatus === 'ok'}
              <div class="sync-status-item">
                <span class="sync-status-label">{$t('settings.syncDuration')}</span>
                <span class="sync-status-value numeric">{(syncStatusData.lastSyncDurationMs / 1000).toFixed(1)}s</span>
              </div>
            {/if}
            {#if syncStatusData?.lastSyncPulled != null && syncStatusData?.lastSyncStatus === 'ok'}
              <div class="sync-status-hint">{$t('settings.syncCountHint')}</div>
            {/if}
          </div>
          <div class="sync-action">
            {#if syncDirty && !syncRunning}
              <div class="sync-unsaved-warn">{$t('settings.syncUnsavedHint')}</div>
            {/if}
            <button class="btn-sync" on:click={handleSyncFromSettings} disabled={syncRunning || syncSaving || syncDirty}>
              {#if syncRunning}
                {syncStatusData?.phase ? $t(`sync.phase.${syncStatusData.phase}`) : $t('sync.syncing')}
                {#if syncStatusData?.pulledCount || syncStatusData?.uploadedCount}
                  <span class="sync-progress-counts">
                    {#if syncStatusData.pulledCount}↓{syncStatusData.pulledCount}{/if}
                    {#if syncStatusData.uploadedCount}↑{syncStatusData.uploadedCount}{/if}
                  </span>
                {/if}
              {:else}
                {syncSaving ? '...' : $t('settings.syncNow')}
              {/if}
            </button>
          </div>
        </div>
      {/if}
    </div>
    {/if}

  </div>
{/if}

<style>
  .settings-tabs-wrap {
    margin-bottom: 1rem;
  }

  .settings-tabs {
    flex-wrap: wrap;
  }

  .sections {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    max-width: 960px;
  }

  .card {
    background: var(--surface);
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-md);
    padding: 1.25rem;
    box-shadow: var(--shadow-sm);
  }

  .group-title-row {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    margin-bottom: 1rem;
  }

  .group-title {
    font-family: var(--font-sans);
    font-size: 1rem;
    font-weight: 700;
    letter-spacing: -0.015em;
    color: var(--text);
    margin-bottom: 1rem;
  }

  .group-title-row .group-title {
    margin-bottom: 0;
  }

  .platform-badge {
    font-family: var(--font-sans);
    font-size: 0.6875rem;
    font-weight: 600;
    letter-spacing: 0.04em;
    padding: 0.15rem 0.5rem;
    border-radius: 6px;
    background: var(--accent-dim);
    color: var(--accent);
    border: 1px solid var(--accent-dim);
  }

  .source-group {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .source-group + .source-group {
    margin-top: 1.25rem;
    padding-top: 1rem;
    border-top: 1px solid var(--border-subtle);
  }

  .source-subtitle {
    font-family: var(--font-sans);
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--text-secondary);
  }

  .fields {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 1rem;
  }

  .field { display: flex; flex-direction: column; gap: 0.35rem; }
  .field.full { grid-column: 1 / -1; }

  .field-label {
    font-family: var(--font-sans);
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--text-secondary);
  }
  .field-hint {
    font-size: 0.75rem;
    color: var(--text-muted);
    line-height: 1.4;
  }

  .field-input {
    font-family: var(--font-sans);
    font-size: 0.875rem;
    padding: 0 0.75rem;
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--text);
    transition: all 0.16s ease;
    width: 100%;
    min-height: var(--control-height);
  }
  .field-input:focus {
    outline: none;
    border-color: var(--accent);
    box-shadow: 0 0 0 2px var(--accent-dim);
  }
  .field-input.mono { font-family: var(--mono); font-size: 0.8125rem; }

  select.field-input { cursor: pointer; appearance: auto; }

  .section-error {
    margin-top: 0.625rem;
    font-size: 0.8125rem;
    color: var(--rose);
  }
  .section-error.compact { margin: 0.5rem 0 0 1.25rem; }

  .import-warning {
    margin: 0.5rem 0 0 1.25rem;
    font-size: 0.8125rem;
    color: var(--text-secondary);
  }

  .section-footer {
    display: flex;
    justify-content: flex-end;
    margin-top: 1.25rem;
    padding-top: 0.875rem;
    border-top: 1px solid var(--border-subtle);
  }

  .btn-save {
    font-family: var(--font-sans);
    font-size: var(--text-xs);
    font-weight: 600;
    height: var(--control-height);
    padding: 0 1rem;
    border: 1px solid var(--accent);
    border-radius: var(--radius-sm);
    background: var(--accent);
    color: #ffffff;
    cursor: pointer;
    transition: background-color 0.14s ease, border-color 0.14s ease;
    min-width: 72px;
  }
  .btn-save:hover:not(:disabled) {
    background: var(--accent-hover);
    border-color: var(--accent-hover);
  }
  .btn-save:disabled { opacity: 0.5; cursor: not-allowed; }
  .btn-save.saved {
    border-color: var(--green);
    background: var(--green-dim);
    color: var(--green);
  }

  .sync-status-section {
    margin-top: 1.25rem;
    padding-top: 1rem;
    border-top: 1px solid var(--border-subtle);
  }
  .sync-status-section .group-title {
    margin-bottom: 0.625rem;
  }
  .sync-status-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.5rem 1.75rem;
    background: var(--raised);
    padding: 1rem;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border-subtle);
  }
  .sync-status-item {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 0.5rem;
    padding: 0.25rem 0;
  }
  .sync-status-item.full {
    grid-column: 1 / -1;
  }
  .sync-status-label {
    font-size: 0.8125rem;
    color: var(--text-muted);
  }
  .sync-status-hint {
    grid-column: 1 / -1;
    font-size: 0.75rem;
    color: var(--text-muted);
    padding-top: 0.25rem;
  }
  .sync-status-value {
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--text);
    text-align: right;
  }
  .sync-status-value.ok { color: var(--green); }
  .sync-status-value.err { color: var(--rose); }
  .sync-action {
    margin-top: 1rem;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.5rem;
  }
  .sync-unsaved-warn {
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--amber);
    background: var(--amber-dim);
    border: 1px solid var(--amber);
    border-radius: var(--radius-sm);
    padding: 0.4rem 0.75rem;
  }
  .btn-sync {
    font-family: var(--font-sans);
    font-size: var(--text-xs);
    font-weight: 600;
    height: var(--control-height);
    padding: 0 1rem;
    border: 1px solid var(--border-medium);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--text);
    cursor: pointer;
    box-shadow: var(--shadow-sm);
    transition: border-color 0.14s ease, color 0.14s ease, background-color 0.14s ease;
  }
  .btn-sync:hover:not(:disabled) {
    border-color: var(--accent);
    color: var(--accent);
    background: var(--raised);
  }
  .btn-sync:disabled { opacity: 0.55; cursor: not-allowed; }

  .sync-progress-counts {
    font-variant-numeric: tabular-nums;
    opacity: 0.75;
    margin-left: 0.25rem;
  }

  .auto-sync-toggle-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
  }

  .toggle-row {
    display: flex;
    gap: 0.75rem;
    align-items: center;
    min-width: 0;
    cursor: pointer;
  }

  .toggle-row input {
    position: absolute;
    opacity: 0;
    pointer-events: none;
  }

  .switch {
    position: relative;
    width: 36px;
    height: 20px;
    border: 1px solid var(--border-medium);
    border-radius: 999px;
    background: var(--raised);
    transition: background 180ms ease, border-color 180ms ease;
    flex-shrink: 0;
  }

  .switch::after {
    content: "";
    position: absolute;
    top: 2px;
    left: 2px;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: var(--text-secondary);
    transition: transform 180ms cubic-bezier(0.16, 1, 0.3, 1), background 180ms ease;
  }

  .toggle-row input:checked + .switch {
    border-color: var(--accent);
    background: var(--accent);
  }

  .toggle-row input:checked + .switch::after {
    background: #ffffff;
    transform: translateX(16px);
  }

  .toggle-row input:focus-visible + .switch {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .toggle-row strong {
    display: block;
    color: var(--text);
    font-size: 0.875rem;
  }

  .interval-control {
    display: inline-flex;
    gap: 0.5rem;
    align-items: center;
    color: var(--text-muted);
    font-size: 0.75rem;
    font-weight: 600;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .interval-control select {
    min-height: 32px;
    padding: 0 1.875rem 0 0.625rem;
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--text-secondary);
    font: inherit;
    cursor: pointer;
  }

  .state-msg { color: var(--text-muted); padding: 2.5rem; text-align: center; }
  .state-msg.error { color: var(--rose); }

  .cloud-setup {
    background: var(--raised);
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-md);
    padding: 1.125rem 1.25rem;
    margin-bottom: 1rem;
  }
  .cloud-setup-title {
    font-family: var(--font-sans);
    font-size: 0.75rem;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--text-muted);
    margin-bottom: 0.875rem;
  }
  .cloud-steps {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .cloud-step {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
  }
  .cloud-step-num {
    width: 22px;
    height: 22px;
    border-radius: 50%;
    border: 1.5px solid var(--border-medium);
    display: flex;
    align-items: center;
    justify-content: center;
    font-family: var(--font-numeric);
    font-variant-numeric: tabular-nums;
    font-size: 0.75rem;
    font-weight: 700;
    color: var(--accent);
    background: var(--surface);
    flex-shrink: 0;
    margin-top: 0.0625rem;
  }
  .cloud-step-body {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }
  .cloud-step-label {
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--text);
  }
  .cloud-step-link {
    font-family: var(--font-sans);
    font-size: 0.75rem;
    color: var(--accent);
    text-decoration: none;
    font-weight: 600;
  }
  .cloud-step-link:hover {
    text-decoration: underline;
  }
  .cloud-status {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.8125rem;
    color: var(--text-secondary);
    padding: 0.5rem 0;
  }
  .status-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--text-muted);
    flex-shrink: 0;
  }
  .status-dot.ok {
    background: var(--green);
  }

  .credential-row {
    display: flex;
    gap: 0.5rem;
    align-items: center;
  }

  .credential-row .field-input {
    flex: 1;
  }

  .btn-ghost {
    font-family: var(--font-sans);
    font-size: 0.75rem;
    font-weight: 600;
    padding: 0.4rem 0.875rem;
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-sm);
    background: var(--raised);
    color: var(--text-secondary);
    cursor: pointer;
    white-space: nowrap;
    transition: all 0.15s ease;
  }

  .btn-ghost:hover {
    color: var(--text);
    border-color: var(--border-medium);
    background: var(--hover);
  }

  .btn-ghost:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .rate-row {
    display: flex;
    gap: 0.5rem;
    align-items: center;
  }
  .rate-row .field-input { flex: 1; }

  .rate-time {
    color: var(--text-muted);
    font-size: 0.75rem;
    margin-left: 0.25rem;
  }

  .detected-tools-list {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .detected-tool {
    padding: 0.625rem 0.875rem;
    border-radius: var(--radius-sm);
    background: var(--raised);
    border: 1px solid var(--border-subtle);
    transition: border-color 0.15s ease;
  }
  .detected-tool:hover {
    border-color: var(--border-medium);
  }

  .detected-tool-header {
    display: flex;
    align-items: center;
    gap: 0.625rem;
  }

  .status-dot.green { background: var(--green); }
  .status-dot.yellow { background: var(--amber); }
  .status-dot.gray { background: var(--text-muted); opacity: 0.4; }

  .detected-tool-name {
    font-family: var(--font-sans);
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--text);
  }

  .detected-tool-status {
    font-family: var(--font-sans);
    font-size: 0.75rem;
    color: var(--text-muted);
    margin-left: auto;
  }

  .not-found-toggle {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    font-family: var(--font-sans);
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--text-muted);
    background: none;
    border: none;
    padding: 0.5rem 0.25rem;
    cursor: pointer;
    transition: color 0.12s;
  }
  .not-found-toggle:hover {
    color: var(--text);
  }

  .not-found-chevron {
    display: inline-flex;
    align-items: center;
    transition: transform 0.15s ease;
  }
  .not-found-chevron.open {
    transform: rotate(90deg);
  }

  .detected-tool.not-found {
    opacity: 0.65;
  }

  .detected-tool-path {
    font-family: var(--mono);
    font-size: 0.75rem;
    color: var(--text-secondary);
    margin-top: 0.35rem;
    margin-left: 1.25rem;
    word-break: break-all;
  }

  .file-input { display: none; }

  .source-actions {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    margin-top: 0.5rem;
    margin-left: 1.25rem;
  }

  .import-btn {
    padding-left: 0;
  }

  .source-result {
    font-family: var(--font-sans);
    font-size: 0.75rem;
    color: var(--green);
    font-weight: 600;
  }

  @media (max-width: 640px) {
    .fields {
      grid-template-columns: 1fr;
    }
    .detected-tool-header,
    .source-actions {
      align-items: flex-start;
    }
    .detected-tool-status {
      margin-left: 0;
    }
    .detected-tool-header {
      flex-wrap: wrap;
    }
    .source-actions {
      flex-direction: column;
      gap: 0.25rem;
    }
  }
</style>
