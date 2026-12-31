import { clsx } from '../../utils/clsx.js'
import appIcon from '../../assets/app-icon.png'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  IconCopyOutline16,
  IconDataOutline16,
  IconDownloadOutline16,
  IconMicOutline16,
  IconPlayMediaOutline16,
  IconRefreshOutline16,
  IconSettingsOutline16,
  IconUploadOutline14,
} from '../base/icons.js'
import {
  IconDislikeLine16,
  IconLikeLine16,
  IconShare16,
} from '../base/officialActionIcons.js'
import { BackupError, exportHistory } from '../../services/chat/backup.js'
import { exportLogFile } from '../../services/log.js'
import {
  checkUpdate,
  GITEE_HOME,
  GITHUB_HOME,
  GITHUB_OWNER,
  getAppVersion,
  type UpdateLink,
} from '../../services/update.js'
import { canDownloadApk, formatBytes, useApkDownload } from '../update/useApkDownload.js'
import { HistoryProgress } from '../history/HistoryProgress.js'
import { useHistoryImport } from '../history/useHistoryImport.js'
import { useChatStore } from '../../services/chat/store.js'
import { isDsSource, isNativeDsSource, parseDsSource } from '../../services/client/dsWeb.js'
import { copyOutcomeToast, emptyCopyOutcome } from '../../services/client/deviceCopy.js'
import { regionCodes, getRegionName, provinces } from '../../services/location.js'
import {
  isChineseBrowser,
  setChatRelay,
  setModel,
  setFontScale,
  FONT_SCALE_STEPS,
  fontStepForScale,
  setChatPageMargin,
  setDesktopMode,
  setPhoneEnterAction,
  setTabletEnterAction,
  setTabletCtrlEnterAction,
  setTabletShiftEnterAction,
  setTabletAltEnterAction,
  setKeyCustomizationEnabled,
  setTabletPageMargin,
  setTabletUiScale,
  TABLET_PAGE_MARGIN_OPTIONS,
  setLocale,
  setLocation,
  setMaxTokens,
  MAX_TOKENS_OPTIONS,
  setReasoningEffort,
  setSourceModel,
  setThemePreference,
  setThinkingDisplay,
  setTtsVoice,
  setUiElementVisible,
  PAGE_MARGIN_OPTIONS,
  useSettings,
  type ThemePreference,
  type ThinkingDisplay,
  type UiElementKey,
} from '../../services/settings.js'
import type { ThinkingEffort } from '../../services/api/types.js'
import { useTranslate, type TranslationKey, type TranslationMessage } from '../../i18n/index.js'
import { Button } from '../base/Button.js'
import { Hint } from '../base/Hint.js'
import { Modal } from '../base/Modal.js'
import { Select } from '../base/Select.js'
import { showToast } from '../base/toastState.js'
import { useDeveloper } from '../../services/developer.js'
import { DeveloperMainPage, DevFilePreviewPage, DevHtmlPage, DevKeyboardPage, DevPreviewsPage, DevTokensPage } from './DeveloperPages.js'
import { BalanceCard, RelayBalanceCard } from './BalanceCard.js'
import { resolveLocalIdentity, useLocalProfile, readAvatar } from '../../services/localProfile.js'
import { RemoteAvatarImage } from '../client/RemoteAvatar.js'
import { RelayEditPage, RelayListPage, RoutesPage, SubPage } from './RelayPages.js'
import { usePullAll } from './pullAllState.js'
import { useGuide } from '../../services/guide.js'
import {
  getActiveLocalAccount,
  LOCAL_ACCOUNTS_EVENT,
  localChatAccounts,
  localDshAccounts,
  localDsAvatarByName,
  modelLabel,
  setActiveLocalAccount,
  setLocalAccountDefaultModel,
} from '../../services/localAccounts.js'
import { StoragePage } from './StoragePage.js'
import { FontSizeSlider } from './FontSizeSlider.js'
import { InterfaceManagement } from './InterfaceManagement.js'
import { ChatImageCompressPage, ImageCompressPage } from './CompressPages.js'
import { useImageCompress } from '../../services/imageCompress.js'
import { useRelay, SYNC_DISABLED } from '../../services/relay.js'
import { useSources } from '../../services/client/sources.js'
import {
  IconSettingBolt,
  IconSettingCompress,
  IconSettingDesktop,
  IconSettingElements,
  IconSettingKeyboard,
  IconSettingFont,
  IconSettingGlobe,
  IconSettingIdentityCard,
  IconSettingImages,
  IconSettingInfo,
  IconSettingLength,
  IconSettingLocation,
  IconSettingMargin,
  IconSettingAccounts,
  IconSettingRoute,
  IconSettingStorage,
  IconSettingModel,
  IconSettingMoon,
  IconSettingPalette,
  IconSettingPerson,
  IconSettingServer,
  IconSettingSliders,
  IconSettingSpeaker,
  IconSettingSync,
  IconSettingThinking,
  IconSettingWallet,
} from './settingsIcons.js'
import {
  closeSettings,
  popSettingsPage,
  pushSettingsPage,
  setSettingsSection,
  useSettingsDialog,
  type SettingsSection,
} from './settingsDialogState.js'
import styles from './Settings.module.css'

/**
 * 设置弹窗：分「通用设置」（主题、语言、朗读音色、位置）与「数据管理」（API Key、导入、导出、删除）。
 * 桌面端为居中弹窗、左侧导航；移动端为底部弹层、导航横排在内容上方
 */
export const SettingsDialog = () => {
  const open = useSettingsDialog((state) => state.open)
  return open ? <SettingsContent /> : null
}

const sections: { value: SettingsSection; label: TranslationKey; icon: ReactNode }[] = [
  {
    value: 'general',
    label: 'settingDialogAsideGeneralOptionLabel',
    icon: <IconSettingsOutline16 />,
  },
  { value: 'data', label: 'settingDialogAsideDataOptionLabel', icon: <IconDataOutline16 /> },
]

const SettingsContent = () => {
  const t = useTranslate()
  // 打开时按调用方指定的分组选中，之后在弹窗内切换
  const section = useSettingsDialog((state) => state.section)
  const pages = useSettingsDialog((state) => state.pages)
  const closingPage = useSettingsDialog((state) => state.closingPage)
  const navRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const [navIndicator, setNavIndicator] = useState<{
    left: number
    top: number
    width: number
    height: number
  } | null>(null)
  // 切换分组不丢失正在输入的 API Key 与导入状态
  const historyImport = useHistoryImport()
  const replacingHistory = useChatStore((state) => state.importingHistory)
  const historyBusy = historyImport.busy || replacingHistory
  // 数据管理里有几项只对本地源有意义（API Key / 余额 / 充值）
  const activeSource = useSources((state) => state.activeSource)
  const localSource = activeSource === 'local' || isNativeDsSource(activeSource)
  const isDsAccount = isDsSource(activeSource)

  // 左右滑动切换「通用设置 / 数据管理」：只在内容区横向滑动时生效，
  // 输入框和横向可滚区域内的手势仍交给它们自己处理。
  const swipeStart = useRef<{ x: number; y: number } | null>(null)
  const switchSection = (direction: 1 | -1) => {
    const index = sections.findIndex((item) => item.value === section)
    const next = sections[index + direction]
    if (next) {
      setSettingsSection(next.value)
    }
  }
  const onPanelTouchStart = (event: React.TouchEvent<HTMLDivElement>) => {
    // 二级页面打开时禁止左右滑动切换通用设置 / 数据管理
    if (pages.length > 0 || event.touches.length !== 1) {
      swipeStart.current = null
      return
    }
    const target = event.target as HTMLElement | null
    if (target?.closest('input, textarea, select, [data-ds-no-swipe]')) {
      swipeStart.current = null
      return
    }
    // 落在可横向滚动的元素上时不要抢手势
    for (let node = target; node && node !== event.currentTarget; node = node.parentElement) {
      const style = getComputedStyle(node)
      if (/auto|scroll/.test(style.overflowX) && node.scrollWidth - node.clientWidth > 4) {
        swipeStart.current = null
        return
      }
    }
    swipeStart.current = { x: event.touches[0].clientX, y: event.touches[0].clientY }
  }
  const onPanelTouchEnd = (event: React.TouchEvent<HTMLDivElement>) => {
    const start = swipeStart.current
    swipeStart.current = null
    if (!start || pages.length > 0) {
      return
    }
    const touch = event.changedTouches[0]
    const dx = touch.clientX - start.x
    const dy = touch.clientY - start.y
    if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.15) {
      return
    }
    switchSection(dx < 0 ? 1 : -1)
  }

  useEffect(() => {
    const content = contentRef.current
    if (content) {
      content.scrollTop = 0
    }
  }, [section])

  useLayoutEffect(() => {
    const nav = navRef.current
    if (!nav) {
      setNavIndicator(null)
      return
    }
    const measure = () => {
      const item = nav.querySelector<HTMLElement>(`[data-settings-section="${section}"]`)
      if (!item) {
        setNavIndicator(null)
        return
      }
      setNavIndicator({
        left: item.offsetLeft,
        top: item.offsetTop,
        width: item.offsetWidth,
        height: item.offsetHeight,
      })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(nav)
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [section, t])

  return (
    <>
      <Modal
        title={t('settings')}
        closable
        noSelect
        backClose={false}
        className={styles.dialog}
        mainClassName={styles.dialogMain}
        mainProps={{
          onTouchStart: onPanelTouchStart,
          onTouchEnd: onPanelTouchEnd,
          onTouchCancel: () => {
            swipeStart.current = null
          },
        }}
        onClose={closeSettings}
      >
        <div
          ref={navRef}
          role="tablist"
          className={styles.navigation}
        >
          <span
            aria-hidden
            className={clsx(styles.navIndicator, navIndicator && styles.navIndicatorVisible)}
            style={
              navIndicator
                ? {
                    width: navIndicator.width,
                    height: navIndicator.height,
                    transform: `translate(${navIndicator.left}px, ${navIndicator.top}px)`,
                  }
                : undefined
            }
          />
          {sections.map((item) => (
            <button
              key={item.value}
              type="button"
              role="tab"
              data-settings-section={item.value}
              aria-selected={section === item.value}
              className={clsx(
                styles.navItem,
                section === item.value && styles.navItemActive
              )}
              onClick={() => setSettingsSection(item.value)}
            >
              {item.icon}
              {t(item.label)}
            </button>
          ))}
        </div>
        <div className={styles.body}>
        <div
          ref={contentRef}
          role="tabpanel"
          className={clsx(styles.content, pages.length > 0 && styles.layerHidden)}
          data-tour={section === 'general' ? 'settings-home' : 'data-home'}
        >
          <div key={section} className={styles.contentInner}>
          {section === 'general' ? (
            <>
              {isDsAccount ? null : (
                <>
                  <ModelSetting />
                  <ModelConfigSetting onOpen={() => pushSettingsPage({ key: 'model-config' })} />
                </>
              )}
              <InterfaceSetting onOpen={() => pushSettingsPage({ key: 'interface' })} />
              <KeySettingsSetting onOpen={() => pushSettingsPage({ key: 'key-settings' })} />
              {isDsAccount ? null : (
                <ProfileSetting onOpen={() => pushSettingsPage({ key: 'profile' })} />
              )}
              <RoutesSetting onOpen={() => pushSettingsPage({ key: 'routes' })} />
              <AboutSetting />
              <DeveloperSetting />
            </>
          ) : (
            <>
              {/* 账号余额 / API Key / 充值只属于本地源；非本地源显示中继上游余额 */}
              {localSource ? (
                <>
                  <BalanceCard />
                  <SettingCell
                    icon={<IconSettingWallet />}
                    label={t('settingsTopUp')}
                    status={null}
                    action={
                      <a
                        className={styles.topUpLink}
                        href={TOP_UP_URL}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {t('topUp')}
                      </a>
                    }
                  />
                </>
              ) : (
                <RelayBalanceCard />
              )}
                  <SettingCell
                    icon={<IconSettingAccounts />}
                    label={t('interfaceManagement')}
                    dataTour="interfaces-entry"
                    status={null}
                    description={t('interfaceManagementDesc')}
                    action={<SubPageLink />}
                    onClick={() => pushSettingsPage({ key: 'interfaces' })}
                  />
              <SettingCell
                icon={<IconSettingSync />}
                label={t('settingsSyncAttach')}
                status={null}
                description={t('settingsSyncAttachDesc')}
                action={<SubPageLink />}
                onClick={() => pushSettingsPage({ key: 'sync-attach' })}
              />
              <SettingCell
                icon={<IconSettingStorage />}
                label={t('settingsStorageUsage')}
                status={null}
                description={t('settingsStorageUsageDesc')}
                action={<SubPageLink />}
                onClick={() => pushSettingsPage({ key: 'storage' })}
              />
              <ImportHistory historyImport={historyImport} disabled={historyBusy} />
              <HistoryProgress kind="import" />
              <ExportHistory disabled={historyBusy} />
              <HistoryProgress kind="export" />
            </>
          )}
          </div>
        </div>
          {(() => {
            const topPage = pages.length > 0 ? pages[pages.length - 1] : null
            const visiblePages = closingPage
              ? topPage && topPage !== closingPage
                ? [topPage, closingPage]
                : [closingPage]
              : topPage
                ? [topPage]
                : []
            return visiblePages.map((page, index) => {
            const closing = closingPage === page
            const zIndex = 10 + index
            if (page.key === 'routes') {
              return <RoutesPage key="routes" onBack={popSettingsPage} closing={closing} zIndex={zIndex} />
            }
            if (page.key === 'model-config') {
              return (
                <SubPage
                  key="model-config"
                  title={t('settingsModelConfig')}
                  onBack={popSettingsPage}
                  closing={closing}
                  zIndex={zIndex}
                >
                  <ReasoningSetting />
                  <MaxTokensSetting />
                </SubPage>
              )
            }
            if (page.key === 'sync-attach') {
              return (
                <SubPage
                  key="sync-attach"
                  title={t('settingsSyncAttach')}
                  onBack={popSettingsPage}
                  closing={closing}
                  zIndex={zIndex}
                >
                  <GroupTitle label={t('settingsGroupRelay')} first />
                  <RelaySetting onOpen={() => pushSettingsPage({ key: 'relay' })} />
                  <RelayServerSetting />
                  <PullAllSetting />
                  <GroupTitle label={t('settingsGroupImage')} />
                  <CompressSetting onOpen={() => pushSettingsPage({ key: 'image-compress' })} />
                  <ChatCompressSetting onOpen={() => pushSettingsPage({ key: 'chat-compress' })} />
                </SubPage>
              )
            }
            if (page.key === 'interface') {
              return (
                <SubPage
                  key="interface"
                  title={t('settingsInterface')}
                  onBack={popSettingsPage}
                  closing={closing}
                  zIndex={zIndex}
                >
                  <InterfaceSettingsPage />
                </SubPage>
              )
            }
            if (page.key === 'font-size') {
              return (
                <SubPage
                  key="font-size"
                  title={t('settingsFontSize')}
                  onBack={popSettingsPage}
                  closing={closing}
                  zIndex={zIndex}
                >
                  <FontSizePage />
                </SubPage>
              )
            }
            if (page.key === 'key-settings') {
              return (
                <SubPage
                  key="key-settings"
                  title={t('settingsKeySettings')}
                  onBack={popSettingsPage}
                  closing={closing}
                  zIndex={zIndex}
                >
                  <KeySettingsPage />
                </SubPage>
              )
            }
            if (page.key === 'ui-elements') {
              return (
                <SubPage
                  key="ui-elements"
                  title={t('settingsUiElements')}
                  onBack={popSettingsPage}
                  closing={closing}
                  zIndex={zIndex}
                >
                  <UiElementsSetting />
                </SubPage>
              )
            }
            if (page.key === 'image-compress') {
              return (
                <SubPage
                  key="image-compress"
                  title={t('settingsImageCompress')}
                  onBack={popSettingsPage}
                  closing={closing}
                  zIndex={zIndex}
                >
                  <ImageCompressPage />
                </SubPage>
              )
            }
            if (page.key === 'chat-compress') {
              return (
                <SubPage
                  key="chat-compress"
                  title={t('settingsChatCompress')}
                  onBack={popSettingsPage}
                  closing={closing}
                  zIndex={zIndex}
                >
                  <ChatImageCompressPage />
                </SubPage>
              )
            }
            if (page.key === 'dev') {
              return (
                <SubPage
                  key="dev"
                  title={t('developerOptionsTitle')}
                  onBack={popSettingsPage}
                  closing={closing}
                  zIndex={zIndex}
                >
                  <DeveloperMainPage />
                </SubPage>
              )
            }
            if (page.key === 'dev-tokens') {
              return (
                <SubPage
                  key="dev-tokens"
                  title={t('devTokensPageTitle')}
                  onBack={popSettingsPage}
                  closing={closing}
                  zIndex={zIndex}
                >
                  <DevTokensPage />
                </SubPage>
              )
            }
            if (page.key === 'dev-keyboard') {
              return (
                <SubPage
                  key="dev-keyboard"
                  title={t('devKeyboardPageTitle')}
                  onBack={popSettingsPage}
                  closing={closing}
                  zIndex={zIndex}
                >
                  <DevKeyboardPage />
                </SubPage>
              )
            }
            if (page.key === 'dev-file-preview') {
              return (
                <SubPage
                  key="dev-file-preview"
                  title={t('devFilePreviewPageTitle')}
                  onBack={popSettingsPage}
                  closing={closing}
                  zIndex={zIndex}
                >
                  <DevFilePreviewPage />
                </SubPage>
              )
            }
            if (page.key === 'dev-html') {
              return (
                <SubPage
                  key="dev-html"
                  title={t('devHtmlPageTitle')}
                  onBack={popSettingsPage}
                  closing={closing}
                  zIndex={zIndex}
                >
                  <DevHtmlPage />
                </SubPage>
              )
            }
            if (page.key === 'dev-previews') {
              return (
                <SubPage
                  key="dev-previews"
                  title={t('devPreviewsPageTitle')}
                  onBack={popSettingsPage}
                  closing={closing}
                  zIndex={zIndex}
                >
                  <DevPreviewsPage />
                </SubPage>
              )
            }
            if (page.key === 'profile') {
              return (
                <SubPage
                  key="profile"
                  title={t('relayIdentityTitle')}
                  onBack={popSettingsPage}
                  closing={closing}
                  zIndex={zIndex}
                >
                  <ProfileSourceSetting />
                  <LocalProfileEditor />
                  <LocationSetting />
                </SubPage>
              )
            }
            if (page.key === 'about') {
              return (
                <SubPage
                  key="about"
                  title={t('settingsAbout')}
                  onBack={popSettingsPage}
                  closing={closing}
                  zIndex={zIndex}
                >
                  <AboutPage />
                </SubPage>
              )
            }
            if (page.key === 'storage') {
              return (
                <StoragePage key="storage" onBack={popSettingsPage} closing={closing} zIndex={zIndex} />
              )
            }
            if (page.key === 'interfaces') {
              return (
                <InterfaceManagement
                  key="interfaces"
                  onBack={popSettingsPage}
                  closing={closing}
                  zIndex={zIndex}
                />
              )
            }
            if (page.key === 'relay') {
              return (
                <RelayListPage
                  key="relay"
                  onBack={popSettingsPage}
                  closing={closing}
                  zIndex={zIndex}
                  onEdit={(relayId) => pushSettingsPage({ key: 'relay-edit', relayId })}
                />
              )
            }
            return (
              <RelayEditPage
                key={`relay-edit-${page.relayId ?? 'new'}`}
                relayId={page.relayId}
                onBack={popSettingsPage}
                closing={closing}
                zIndex={zIndex}
              />
            )
            })
          })()}
        </div>
      </Modal>
      {historyImport.file ? <ImportConfirm historyImport={historyImport} /> : null}
    </>
  )
}

const LocationSetting = () => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  const location = useSettings((state) => state.location)
  const province =
    location?.region === 'CN'
      ? provinces.find((item) => item.code === location.province)
      : undefined

  return (
    <div className={clsx(styles.cell, styles.locationCell)}>
      <div className={styles.locationHead}>
        <span className={styles.cellIcon}>
          <IconSettingLocation />
        </span>
        <div className={styles.label}>{t('settingsLocation')}</div>
      </div>
      <div className={styles.locationSelectors}>
        {isChineseBrowser() ? (
          <>
            <Select
              ariaLabel={t('settingsLocationProvince')}
              className={styles.provinceSelect}
              value={province?.code ?? ''}
              placeholder={t('settingsLocationProvince')}
              options={provinces.map((item) => ({ value: item.code, label: item.name }))}
              onChange={(value) => {
                if (value !== province?.code) {
                  setLocation({ region: 'CN', province: value })
                }
              }}
            />
            <Select
              ariaLabel={t('settingsLocationCity')}
              className={styles.citySelect}
              value={province ? (location?.city ?? '') : ''}
              disabled={!province?.cities.length}
              placeholder={t('settingsLocationCity')}
              options={
                province?.cities.map((item) => ({ value: item.code, label: item.name })) ?? []
              }
              onChange={(value) => {
                if (province) {
                  setLocation({ region: 'CN', province: province.code, city: value })
                }
              }}
            />
          </>
        ) : (
          <Select
            ariaLabel={t('settingsLocationRegion')}
            className={styles.regionSelect}
            value={location?.region ?? ''}
            placeholder={t('settingsLocationRegion')}
            options={regionCodes
              .map((code) => ({ value: code, label: getRegionName(code, locale) }))
              .sort((a, b) => a.label.localeCompare(b.label, locale))}
            onChange={(value) => setLocation({ region: value })}
          />
        )}
      </div>
    </div>
  )
}

const LocaleSetting = () => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  return (
    <SettingCell
      icon={<IconSettingGlobe />}
      label={t('settingsLocalePreference')}
      status={null}
      action={
        <Select
          ariaLabel={t('settingsLocalePreference')}
          value={locale}
          options={[
            { value: 'zh-CN', label: t('settingsLocaleZhCN'), lang: 'zh-CN' },
            { value: 'en-US', label: t('settingsLocaleEnUS'), lang: 'en' },
          ]}
          onChange={setLocale}
        />
      }
    />
  )
}

/** 朗读音色：stella（海星，女声）/ tide（暗潮，男声） */
const TtsVoiceSetting = () => {
  const t = useTranslate()
  const ttsVoice = useSettings((state) => state.ttsVoice)
  return (
    <SettingCell
      icon={<IconSettingSpeaker />}
      label={t('settingsTtsVoice')}
      status={null}
      action={
        <Select
          ariaLabel={t('settingsTtsVoice')}
          value={ttsVoice}
          options={[
            { value: 'stella', label: t('settingsTtsVoiceStella') },
            { value: 'tide', label: t('settingsTtsVoiceTide') },
          ]}
          onChange={setTtsVoice}
        />
      }
    />
  )
}

/** 覆盖导入的二次确认，叠在设置弹窗上 */
const ImportConfirm = ({
  historyImport,
}: {
  historyImport: ReturnType<typeof useHistoryImport>
}) => {
  const t = useTranslate()
  return (
    <Modal
      title={t('historyImportConfirmTitle')}
      className={styles.importConfirm}
      onClose={historyImport.cancel}
      footer={
        <>
          <Button variant="outlined" size="m" autoFocus onClick={historyImport.cancel}>
            {t('cancel')}
          </Button>
          <Button variant="dangerOutlined" size="m" onClick={() => void historyImport.confirm()}>
            {t('historyImportConfirm')}
          </Button>
        </>
      }
    >
      <div className={styles.importConfirmText}>{t('historyImportConfirmDescription')}</div>
    </Modal>
  )
}

const themeOptions: { value: ThemePreference; label: TranslationKey }[] = [
  { value: 'light', label: 'avatarMenuSettingsDialogThemeSelectLightOption' },
  { value: 'dark', label: 'avatarMenuSettingsDialogThemeSelectDarkOption' },
  { value: 'system', label: 'avatarMenuSettingsDialogThemeSelectSystemOption' },
]

/**
 * 深色设置：与其它设置项同排，右侧是分段选项卡，省出三张卡片的高度。
 */
const ThemeSetting = () => {
  const t = useTranslate()
  const themePreference = useSettings((state) => state.themePreference)
  const desktopMode = useSettings((state) => state.desktopMode)
  const tabletUiScale = useSettings((state) => state.tabletUiScale)
  const fontScale = useSettings((state) => state.fontScale)
  const label = t('settingsDarkMode')
  const groupRef = useRef<HTMLDivElement>(null)
  const [indicator, setIndicator] = useState<{ left: number; width: number } | null>(null)
  useLayoutEffect(() => {
    const group = groupRef.current
    if (!group) {
      setIndicator(null)
      return
    }
    const measure = () => {
      const active = group.querySelector<HTMLElement>('[data-theme-option][aria-checked="true"]')
      if (!active) {
        setIndicator(null)
        return
      }
      // 用布局偏移测量，避免根元素 CSS zoom 变化时 getBoundingClientRect 的瞬时误差
      const next = { left: active.offsetLeft, width: active.offsetWidth }
      setIndicator((prev) =>
        prev && prev.left === next.left && prev.width === next.width ? prev : next
      )
    }
    measure()
    const frame = requestAnimationFrame(measure)
    const observer = new ResizeObserver(measure)
    observer.observe(group)
    window.addEventListener('resize', measure)
    window.addEventListener('orientationchange', measure)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('resize', measure)
      window.removeEventListener('orientationchange', measure)
    }
  }, [themePreference, t, desktopMode, tabletUiScale])
  // 大字体下分段控件太宽，改用普通下拉列表，避免挤压标题或溢出
  if (fontScale >= 1.3) {
    return (
      <SettingCell
        icon={<IconSettingMoon />}
        label={label}
        status={null}
        action={
          <Select
            ariaLabel={label}
            value={themePreference}
            options={themeOptions.map((option) => ({
              value: option.value,
              label: t(option.label),
            }))}
            onChange={setThemePreference}
          />
        }
      />
    )
  }
  return (
    <SettingCell
      icon={<IconSettingMoon />}
      label={label}
      status={null}
      action={
        <div ref={groupRef} role="radiogroup" aria-label={label} className={styles.segmented}>
          <span
            aria-hidden
            className={clsx(
              styles.segmentIndicator,
              indicator && styles.segmentIndicatorVisible
            )}
            style={
              indicator
                ? { width: indicator.width, transform: `translateX(${indicator.left}px)` }
                : undefined
            }
          />
          {themeOptions.map((option) => (
            <button
              key={option.value}
              type="button"
              role="radio"
              data-theme-option={option.value}
              aria-checked={themePreference === option.value}
              className={clsx(
                styles.segment,
                themePreference === option.value && styles.segmentActive
              )}
              onClick={() => setThemePreference(option.value)}
            >
              {t(option.label)}
            </button>
          ))}
        </div>
      }
    />
  )
}

/** 桌面端模式：强制使用桌面布局与交互 */
const DesktopModeSetting = () => {
  const t = useTranslate()
  const desktopMode = useSettings((state) => state.desktopMode)
  return (
    <SettingCell
      icon={<IconSettingDesktop />}
      label={t('settingsDesktopMode')}
      status={null}
      description={t('settingsDesktopModeDesc')}
      action={
        <button
          type="button"
          role="switch"
          aria-checked={desktopMode}
          aria-label={t('settingsDesktopMode')}
          className={clsx(styles.switch, desktopMode && styles.switchOn)}
          onClick={() => setDesktopMode(!desktopMode)}
        >
          <span className={styles.switchKnob} />
        </button>
      }
    />
  )
}

/** 页边距：按当前布局只展示手机模式或平板模式中的一项，不展示具体 px 数值 */
const PageMarginSetting = () => {
  const t = useTranslate()
  const desktopMode = useSettings((state) => state.desktopMode)
  const margin = useSettings((state) => state.chatPageMargin)
  const tabletMargin = useSettings((state) => state.tabletPageMargin)
  const phoneLabels: Record<number, TranslationKey> = {
    10: 'pageMarginNarrow',
    20: 'pageMarginStandard',
    30: 'pageMarginWide',
    40: 'pageMarginWider',
  }
  const tabletLabels: Record<number, TranslationKey> = {
    120: 'pageMarginNarrow',
    180: 'pageMarginWide',
    240: 'pageMarginStandard',
    300: 'pageMarginWider',
    360: 'pageMarginExtraWide',
  }
  if (desktopMode) {
    return (
      <SettingCell
        icon={<IconSettingMargin />}
        label={t('settingsTabletPageMargin')}
        status={null}
        action={
          <Select
            ariaLabel={t('settingsTabletPageMargin')}
            value={String(tabletMargin)}
            options={TABLET_PAGE_MARGIN_OPTIONS.map((value) => ({
              value: String(value),
              label: t(tabletLabels[value] ?? 'pageMarginStandard'),
            }))}
            onChange={(value) => setTabletPageMargin(Number(value))}
          />
        }
      />
    )
  }
  return (
    <SettingCell
      icon={<IconSettingMargin />}
      label={t('settingsPhonePageMargin')}
      status={null}
      action={
        <Select
          ariaLabel={t('settingsPhonePageMargin')}
          value={String(margin)}
          options={PAGE_MARGIN_OPTIONS.map((value) => ({
            value: String(value),
            label: t(phoneLabels[value] ?? 'pageMarginStandard'),
          }))}
          onChange={(value) => setChatPageMargin(Number(value))}
        />
      }
    />
  )
}

/** 平板模式界面缩放：50%–150%，默认 80% */
const TabletUiScaleSetting = () => {
  const t = useTranslate()
  const scale = useSettings((state) => state.tabletUiScale)
  const [draft, setDraft] = useState(String(scale))
  useEffect(() => {
    setDraft(String(scale))
  }, [scale])
  const commit = () => {
    const value = Number(draft)
    if (!Number.isFinite(value)) {
      setDraft(String(scale))
      return
    }
    const clamped = Math.max(50, Math.min(150, Math.round(value)))
    setTabletUiScale(clamped)
    setDraft(String(clamped))
  }
  return (
    <SettingCell
      icon={<IconSettingDesktop />}
      label={t('settingsTabletUiScale')}
      status={null}
      description={t('settingsTabletUiScaleDesc')}
      action={
        <span className={styles.scaleInputWrap}>
          <input
            className={styles.scaleInput}
            type="number"
            inputMode="numeric"
            min={50}
            max={150}
            step={5}
            value={draft}
            aria-label={t('settingsTabletUiScale')}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.currentTarget.blur()
              }
            }}
          />
          <span className={styles.scaleUnit}>%</span>
        </span>
      }
    />
  )
}

const FontSizeSetting = ({ onOpen }: { onOpen: () => void }) => {
  const t = useTranslate()
  return (
    <SettingCell
      icon={<IconSettingFont />}
      label={t('settingsFontSize')}
      dataTour="interface-settings"
      status={null}
      action={<SubPageLink />}
      onClick={onOpen}
    />
  )
}

/** 字体大小二级页：实时预览 + 7 档滑块，拖动即时生效 */
const FontSizePage = () => {
  const t = useTranslate()
  const fontScale = useSettings((state) => state.fontScale)
  const step = fontStepForScale(fontScale)
  const scale = FONT_SCALE_STEPS[step]
  // 原生壳已经通过 WebView textZoom 放大全部文字；网页环境没有桥接时由预览区自行缩放
  const nativeZoom =
    typeof window !== 'undefined' &&
    typeof (window as unknown as { AndroidTheme?: { setTextZoom?: unknown } }).AndroidTheme
      ?.setTextZoom === 'function'
  const previewScale = nativeZoom ? 1 : scale
  return (
    <div className={styles.fontSizePage}>
      <div className={styles.fontSizePreview}>
        <div className={styles.fontSizePreviewRow}>
          <div
            className={styles.fontSizePreviewBubble}
            style={{
              fontSize: `${17 * previewScale}px`,
              lineHeight: `${24 * previewScale}px`,
            }}
          >
            {t('fontSizePreviewText')}
          </div>
        </div>
        <p
          className={styles.fontSizePreviewText}
          style={{
            fontSize: `${17 * previewScale}px`,
            lineHeight: `${26 * previewScale}px`,
          }}
        >
          {t('fontSizeAdjustHint')}
        </p>
        <p
          className={styles.fontSizePreviewText}
          style={{
            fontSize: `${17 * previewScale}px`,
            lineHeight: `${26 * previewScale}px`,
          }}
        >
          {t('fontSizeFeedbackHint')}
        </p>
      </div>
      <div className={styles.fontSizePanel}>
        <FontSizeSlider
          step={step}
          onChange={(next) => setFontScale(FONT_SCALE_STEPS[next])}
        />
      </div>
    </div>
  )
}

/** 推理强度：仅开启深度思考时生效，对应 output_config.effort */
const ReasoningSetting = () => {
  const t = useTranslate()
  const effort = useSettings((state) => state.reasoningEffort)
  return (
    <SettingCell
      icon={<IconSettingBolt />}
      label={
        <>
          {t('settingsReasoningEffort')}
          <Hint text={t('settingsReasoningModelHint')} placement="top" />
        </>
      }
      status={null}
      action={
        <Select
          ariaLabel={t('settingsReasoningEffort')}
          value={effort}
          options={[
            { value: 'low', label: t('reasoningLow') },
            { value: 'high', label: t('reasoningHigh') },
            { value: 'max', label: t('reasoningMax') },
          ]}
          onChange={(value) => setReasoningEffort(value as ThinkingEffort)}
        />
      }
    />
  )
}

/** 最大输出长度：max_tokens，默认交给服务端 */
/**
 * 模型选择：
 * - 本地源：账号 / API Key × Flash / Pro（多源改造后中继频道从本地模型里下线）
 * - 非本地源：模型来自服务器的 `/client/models?source=…`，DS 源只有 `ds-chat`；
 *   选中的模型写进 `settings.sourceModels[sourceId]`
 */
const ModelSetting = () => {
  const t = useTranslate()
  const tourActive = useGuide((state) => state.tour)
  const chatRelayId = useSettings((state) => state.chatRelayId)
  const sourceModels = useSettings((state) => state.sourceModels)
  const activeSource = useSources((state) => state.activeSource)
  const sources = useSources((state) => state.sources)
  const serverModels = useSources((state) => state.models[activeSource])
  const loadModels = useSources((state) => state.loadModels)
  const isLocal = activeSource === 'local'
  const [localAccountTick, setLocalAccountTick] = useState(0)

  // 非本地源：进设置页时补一次模型列表（store 内有缓存，重复进入不会反复打请求）
  useEffect(() => {
    if (!isLocal) {
      void loadModels(activeSource)
    }
  }, [isLocal, activeSource, loadModels])

  // 本地源只保留账号 / API Key 通道，清掉旧版遗留的「中继频道」，
  // 否则会出现「界面显示的模型」与「实际发送通道」不一致
  useEffect(() => {
    if (isLocal && chatRelayId) {
      setChatRelay(null)
    }
  }, [isLocal, chatRelayId])

  if (tourActive) {
    return (
      <div className={clsx(styles.cell, styles.modelCell)} data-tour="model">
        <div className={styles.modelHead}>
          <span className={styles.cellIcon}>
            <IconSettingModel />
          </span>
          <span className={styles.label}>{t('settingsModel')}</span>
        </div>
        <Select
          ariaLabel={t('settingsModel')}
          value="tour-demo"
          options={[{ value: 'tour-demo', label: t('tourDemoModel') }]}
          onChange={() => undefined}
        />
        <div className={styles.description}>{t('tourDemoModelDesc')}</div>
      </div>
    )
  }

  if (!isLocal) {
    const options = serverModels?.dsChat
      ? [{ value: serverModels.dsChat.id, label: serverModels.dsChat.name }]
      : (serverModels?.items ?? [])
          .filter((item) => item.available !== false)
          .map((item) => ({ value: item.id, label: item.name }))
    if (options.length === 0) {
      const status: Status = serverModels?.loading
        ? { key: 'settingsModelLoading' }
        : serverModels?.error
          ? { key: 'settingsModelLoadFailed', params: { message: serverModels.error }, error: true }
          : { key: 'settingsModelEmpty' }
      return (
        <SettingCell
          icon={<IconSettingModel />}
          label={t('settingsModelServer')}
          dataTour="model"
          status={status}
          action={<span />}
        />
      )
    }
    const current = sourceModels[activeSource]
    const value =
      current && options.some((option) => option.value === current)
        ? current
        : (options[0]?.value ?? '')
    const sourceLabel = sources.find((item) => item.id === activeSource)?.label ?? activeSource
    return (
      <div className={clsx(styles.cell, styles.modelCell)} data-tour="model">
        <div className={styles.modelHead}>
          <span className={styles.cellIcon}>
            <IconSettingModel />
          </span>
          <span className={styles.label}>{t('settingsModelServer')}</span>
        </div>
        <Select
          ariaLabel={t('settingsModelServer')}
          value={value}
          options={options}
          onChange={(next) => setSourceModel(activeSource, next)}
        />
        <div className={styles.description}>{sourceLabel}</div>
      </div>
    )
  }

  // 本地源：账号与模型合并成一个下拉（皓·Flash / 131·Flash），不再单独选账号
  void localAccountTick
  const localAccounts = localChatAccounts()
  const activeLocal = getActiveLocalAccount()
  if (!activeLocal) {
    return (
      <SettingCell
        icon={<IconSettingModel />}
        label={t('settingsModel')}
        dataTour="model"
        status={{ key: 'modelNoLocalAccount', error: true }}
        hint={t('modelOpenAccountManagement')}
        action={<SubPageLink />}
        onClick={() => pushSettingsPage({ key: 'interfaces' })}
      />
    )
  }
  const modelOptions = localAccounts.flatMap((account) =>
    account.models.map((id) => ({
      value: `${account.id}::${id}`,
      label: `${account.name}·${modelLabel(id)}`,
    }))
  )
  const currentValue = `${activeLocal.id}::${activeLocal.defaultModel}`
  const choose = (value: string) => {
    const split = value.indexOf('::')
    if (split <= 0) {
      return
    }
    const accountId = value.slice(0, split)
    const model = value.slice(split + 2)
    const account = localAccounts.find((item) => item.id === accountId)
    if (!account) {
      return
    }
    setActiveLocalAccount(accountId)
    setChatRelay(null)
    const result = setLocalAccountDefaultModel(accountId, model)
    if (result.ok) {
      setModel(model)
    } else {
      setModel(account.defaultModel)
    }
    setLocalAccountTick((value) => value + 1)
  }
  return (
    <div className={clsx(styles.cell, styles.modelCell)} data-tour="model">
      <div className={styles.modelHead}>
        <span className={styles.cellIcon}>
          <IconSettingModel />
        </span>
        <span className={styles.label}>{t('settingsModel')}</span>
      </div>
      <Select
        ariaLabel={t('settingsModel')}
        value={currentValue}
        options={modelOptions}
        onChange={choose}
      />
      <div className={styles.description}>{t('settingsLocalAccountDesc')}</div>
    </div>
  )
}

/** 思考过程展示：折叠 / 展开 / 仅展示最新部分（限高滚动） */
const ThinkingDisplaySetting = () => {
  const t = useTranslate()
  const thinkingDisplay = useSettings((state) => state.thinkingDisplay)
  return (
    <SettingCell
      icon={<IconSettingThinking />}
      label={t('settingsThinkingDisplay')}
      status={null}
      action={
        <Select
          ariaLabel={t('settingsThinkingDisplay')}
          value={thinkingDisplay}
          options={[
            { value: 'collapsed', label: t('thinkingDisplayCollapsed') },
            { value: 'full', label: t('thinkingDisplayFull') },
            { value: 'latest', label: t('thinkingDisplayLatest') },
          ]}
          onChange={(value) => setThinkingDisplay(value as ThinkingDisplay)}
        />
      }
    />
  )
}

const MaxTokensSetting = () => {
  const t = useTranslate()
  const maxTokens = useSettings((state) => state.maxTokens)
  return (
    <SettingCell
      icon={<IconSettingLength />}
      label={t('settingsMaxTokens')}
      status={null}
      action={
        <Select
          ariaLabel={t('settingsMaxTokens')}
          value={String(maxTokens)}
          options={MAX_TOKENS_OPTIONS.map((value) => ({
            value: String(value),
            label: `${value / 1024}K`,
          }))}
          onChange={(value) => setMaxTokens(Number(value))}
        />
      }
    />
  )
}

/** DeepSeek 开放平台充值页 */
const TOP_UP_URL = 'https://platform.deepseek.com/top_up'

/** GitHub 仓库信息，用于「关于软件」与检查更新 */
const DEV_AVATAR = `https://github.com/${GITHUB_OWNER}.png`

type UpdateState = 'idle' | 'checking' | 'latest' | 'available' | 'error'

/** WebView 调试：默认关闭，开启前必须确认风险 */
/** 关于软件：通用设置入口，点击进入二级页面 */
const AboutSetting = () => {
  const t = useTranslate()
  return (
    <SettingCell
      icon={<IconSettingInfo />}
      label={t('settingsAbout')}
      dataTour="about"
      status={null}
      description={t('settingsAboutDesc')}
      action={<SubPageLink />}
      onClick={() => pushSettingsPage({ key: 'about' })}
    />
  )
}

const DeveloperSetting = () => {
  const t = useTranslate()
  const unlocked = useDeveloper((state) => state.unlocked)
  if (!unlocked) {
    return null
  }
  return (
    <SettingCell
      icon={<IconSettingBolt />}
      label={t('developerOptionsTitle')}
      status={null}
      description={t('developerEntryDesc')}
      action={<SubPageLink />}
      onClick={() => pushSettingsPage({ key: 'dev' })}
    />
  )
}

const readWebviewVersion = (): string => {
  try {
    const bridge = (
      window as unknown as { AndroidApp?: { webviewVersion?: () => string } }
    ).AndroidApp
    const value = bridge?.webviewVersion?.()
    if (value) {
      return String(value)
    }
  } catch {
    // ignore
  }
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  const match = /(?:Edg|Chrome)\/([\d.]+)/.exec(ua)
  return match ? match[1] : '—'
}

const readMygoVersion = (): string => {
  try {
    const bridge = (window as unknown as { AndroidApp?: { mygoVersion?: () => string } }).AndroidApp
    const value = bridge?.mygoVersion?.()
    return value ? String(value) : '—'
  } catch {
    return '—'
  }
}

/** 关于软件二级页面：软件/框架/WebView 版本、作者、项目链接、更新与日志导出 */
const AboutPage = () => {
  const t = useTranslate()
  const [update, setUpdate] = useState<UpdateState>('idle')
  const [latestVersion, setLatestVersion] = useState('')
  const [downloads, setDownloads] = useState<UpdateLink[]>([
    { source: 'gitee', url: GITEE_HOME },
    { source: 'github', url: GITHUB_HOME },
  ])
  const [apkTarget, setApkTarget] = useState<{ url: string; name: string; size: number } | null>(null)
  const apk = useApkDownload()
  const [avatarUrl, setAvatarUrl] = useState(DEV_AVATAR)
  const [mygoVersion] = useState(readMygoVersion)
  const [webviewVersion] = useState(readWebviewVersion)

  useEffect(() => {
    let cancelled = false
    fetch(`https://api.github.com/users/${GITHUB_OWNER}`)
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { avatar_url?: string } | null) => {
        if (!cancelled && typeof data?.avatar_url === 'string' && data.avatar_url) {
          setAvatarUrl(data.avatar_url)
        }
      })
      .catch(() => {
        // 解析失败保留默认地址
      })
    return () => {
      cancelled = true
    }
  }, [])

  // 连点作者头像 5 次解锁开发者选项
  const taps = useRef(0)
  const tapTimer = useRef<number | null>(null)
  const onAvatarTap = () => {
    taps.current += 1
    if (tapTimer.current) {
      window.clearTimeout(tapTimer.current)
    }
    tapTimer.current = window.setTimeout(() => {
      taps.current = 0
    }, 1500)
    if (taps.current >= 5) {
      taps.current = 0
      if (tapTimer.current) {
        window.clearTimeout(tapTimer.current)
        tapTimer.current = null
      }
      useDeveloper.getState().unlockDeveloper()
      showToast({ key: 'developerUnlockedToast' })
    }
  }

  const onCheck = async () => {
    setUpdate('checking')
    try {
      const result = await checkUpdate()
      setLatestVersion(result.version)
      setDownloads(result.links)
      setApkTarget(
        result.apkUrl ? { url: result.apkUrl, name: result.apkName, size: result.apkSize } : null
      )
      setUpdate(result.upToDate ? 'latest' : 'available')
    } catch {
      setUpdate('error')
    }
  }

  const onExportLog = () => {
    try {
      if (exportLogFile() === 'failed') {
        showToast({ key: 'logExportFailed', type: 'error' })
      }
    } catch {
      showToast({ key: 'logExportFailed', type: 'error' })
    }
  }

  const updateStatusText =
    apk.phase === 'downloading'
      ? t('updateDownloadingSize', {
          percent: apk.percent,
          size: formatBytes(apk.total || apkTarget?.size || 0),
        })
      : apk.phase === 'permission'
        ? t('updateNeedPermission')
        : apk.phase === 'error'
          ? t('updateFailed')
          : apk.phase === 'install'
            ? t('updateInstalling')
            : apk.phase === 'ready'
              ? t('updateReady')
              : ''

  return (
    <div className={styles.aboutPage}>
      <div className={styles.aboutHero}>
        <img
          className={styles.aboutHeroAvatar}
          src={appIcon}
          alt=""
        />
        <div className={styles.aboutHeroText}>
          <div className={styles.aboutHeroName}>DeepLink</div>
          <div className={styles.aboutHeroSub}>{t('aboutDeveloperName')}</div>
        </div>
      </div>

      <SettingCell
        icon={<IconSettingInfo />}
        label={t('aboutAppName')}
        status={null}
        action={<span className={styles.aboutValue}>DeepLink</span>}
      />
      <SettingCell
        icon={<IconSettingInfo />}
        label={t('aboutVersionLabel')}
        status={null}
        action={<span className={styles.aboutValue}>{getAppVersion()}</span>}
      />
      <SettingCell
        icon={<IconSettingBolt />}
        label={t('aboutMygoVersion')}
        status={null}
        action={<span className={styles.aboutValue}>{mygoVersion}</span>}
      />
      <SettingCell
        icon={<IconSettingGlobe />}
        label={t('aboutWebviewVersion')}
        status={null}
        action={<span className={styles.aboutValue}>{webviewVersion}</span>}
      />
      <SettingCell
        icon={<IconSettingPerson />}
        label={t('aboutAuthor')}
        status={null}
        action={
          <span className={styles.aboutAuthor}>
            <img
              className={styles.aboutAuthorAvatar}
              src={avatarUrl}
              referrerPolicy="no-referrer"
              alt=""
              onClick={onAvatarTap}
            />
            <span className={styles.aboutValue}>xdtbp</span>
          </span>
        }
      />
      <SettingCell
        icon={<IconSettingGlobe />}
        label={t('aboutGithubRepo')}
        status={null}
        action={
          <a className={styles.aboutLink} href={GITHUB_HOME} target="_blank" rel="noreferrer">
            {GITHUB_HOME.replace(/^https?:\/\//, '')}
          </a>
        }
      />
      <SettingCell
        icon={<IconSettingGlobe />}
        label={t('aboutGiteeRepo')}
        status={null}
        action={
          <a className={styles.aboutLink} href={GITEE_HOME} target="_blank" rel="noreferrer">
            {GITEE_HOME.replace(/^https?:\/\//, '')}
          </a>
        }
      />
      <SettingCell
        icon={<IconRefreshOutline16 />}
        label={t('aboutCheckUpdate')}
        status={null}
        action={
          <Button
            variant="outlined"
            size="m"
            className={styles.cellButton}
            disabled={update === 'checking'}
            onClick={() => void onCheck()}
          >
            {update === 'checking' ? t('aboutChecking') : t('aboutCheckUpdate')}
          </Button>
        }
      />
      {update === 'latest' ? (
        <div className={styles.aboutUpdate}>
          {t('aboutLatest', { version: latestVersion || getAppVersion() })}
        </div>
      ) : null}
      {update === 'available' ? (
        <div className={styles.aboutUpdate}>
          <div>{t('aboutAvailable', { version: latestVersion })}</div>
          {apkTarget && canDownloadApk() ? (
            apk.phase === 'idle' ? (
              <Button
                variant="outlined"
                size="m"
                className={styles.aboutCheckButton}
                onClick={() => apk.start(apkTarget.url, apkTarget.name)}
              >
                {t('updateNow')}
              </Button>
            ) : (
              <>
                <div className={styles.aboutLogHint}>{updateStatusText}</div>
                {apk.phase === 'downloading' ? (
                  <div className={styles.aboutProgress} aria-hidden>
                    <span style={{ width: `${apk.percent > 0 ? apk.percent : 8}%` }} />
                  </div>
                ) : null}
                {apk.phase === 'permission' ? (
                  <>
                    <Button
                      variant="outlined"
                      size="m"
                      className={styles.aboutCheckButton}
                      onClick={apk.openSettings}
                    >
                      {t('updateGrantPermission')}
                    </Button>
                    <Button
                      variant="outlined"
                      size="m"
                      className={styles.aboutCheckButton}
                      onClick={apk.retryInstall}
                    >
                      {t('updateRetryInstall')}
                    </Button>
                  </>
                ) : null}
                {apk.phase === 'install' ? (
                  <Button
                    variant="outlined"
                    size="m"
                    className={styles.aboutCheckButton}
                    onClick={apk.retryInstall}
                  >
                    {t('updateRetryInstall')}
                  </Button>
                ) : null}
              </>
            )
          ) : null}
          <div className={styles.aboutDownloads}>
            {downloads.map((link) => (
              <a
                key={link.source}
                className={styles.aboutDownloadLink}
                href={link.url}
                target="_blank"
                rel="noreferrer"
              >
                {link.source === 'gitee' ? t('updateViaGitee') : t('updateViaGithub')}
              </a>
            ))}
          </div>
        </div>
      ) : null}
      {update === 'error' ? (
        <div className={styles.aboutUpdate}>{t('aboutCheckFailed')}</div>
      ) : null}
      <SettingCell
        icon={<IconDownloadOutline16 />}
        label={t('aboutExportLog')}
        description={t('aboutExportLogHint')}
        status={null}
        action={
          <Button variant="outlined" size="m" className={styles.cellButton} onClick={onExportLog}>
            {t('aboutExport')}
          </Button>
        }
      />
      <p className={styles.aboutPageDisclaimer}>{t('aboutDisclaimer')}</p>
    </div>
  )
}

/** `reason` 为失败原因的文案 key，展示时按当前语言翻译后填入 `message` 参数。 */
type Status = (TranslationMessage & { error?: boolean; reason?: TranslationKey }) | null

/** 导出失败附带原因：预期的错误用对应文案作原因，其他错误用错误信息。 */
const errorStatus = (key: TranslationKey, error: unknown): Status => ({
  key,
  ...(error instanceof BackupError
    ? { reason: error.key }
    : { params: { message: error instanceof Error ? error.message : String(error) } }),
  error: true,
})

/** 通用设置 → 模型配置（推理强度、最大输出长度） */
const ModelConfigSetting = ({ onOpen }: { onOpen: () => void }) => {
  const t = useTranslate()
  const activeInfo = useSources(
    (state) => state.sources.find((item) => item.id === state.activeSource) ?? null
  )
  if (activeInfo?.kind === 'ds') {
    return (
      <SettingCell
        icon={<IconSettingSliders />}
        label={t('settingsModelConfig')}
        dataTour="model-config"
        status={{ key: 'settingsModelConfigUnavailable' }}
        action={null}
        disabled
      />
    )
  }
  return (
    <SettingCell
      icon={<IconSettingSliders />}
      label={t('settingsModelConfig')}
      dataTour="model-config"
      status={null}
      description={t('settingsModelConfigDesc')}
      action={<SubPageLink />}
      onClick={onOpen}
    />
  )
}

const UI_ELEMENT_OPTIONS: {
  key: UiElementKey
  label: TranslationKey
  icon: ReactNode
}[] = [
  { key: 'mainSettings', label: 'uiElementMainSettings', icon: <IconSettingsOutline16 /> },
  { key: 'like', label: 'uiElementLike', icon: <IconLikeLine16 /> },
  { key: 'dislike', label: 'uiElementDislike', icon: <IconDislikeLine16 /> },
  { key: 'usage', label: 'uiElementUsage', icon: <IconDataOutline16 /> },
  { key: 'voiceInput', label: 'uiElementVoiceInput', icon: <IconMicOutline16 /> },
  { key: 'readAloud', label: 'uiElementReadAloud', icon: <IconPlayMediaOutline16 /> },
  { key: 'share', label: 'uiElementShare', icon: <IconShare16 /> },
  { key: 'copy', label: 'uiElementCopy', icon: <IconCopyOutline16 /> },
  { key: 'regenerate', label: 'uiElementRegenerate', icon: <IconRefreshOutline16 /> },
]

/** 界面设置 → 界面元素显示：逐项控制图标 / 按钮是否显示 */
const UiElementsSetting = () => {
  const t = useTranslate()
  const uiElements = useSettings((state) => state.uiElements)
  return (
    <div className={styles.uiElementList}>
      {UI_ELEMENT_OPTIONS.map(({ key, label, icon }) => {
        const visible = uiElements[key]
        return (
          <div key={key} className={styles.uiElementRow}>
            <span className={styles.uiElementIcon} aria-hidden>
              {icon}
            </span>
            <span className={styles.uiElementLabel}>{t(label)}</span>
            <button
              type="button"
              role="switch"
              aria-checked={visible}
              aria-label={t(label)}
              className={clsx(styles.switch, visible && styles.switchOn)}
              onClick={() => setUiElementVisible(key, !visible)}
            >
              <span className={styles.switchKnob} />
            </button>
          </div>
        )
      })}
    </div>
  )
}

/** 通用设置 → 按键设置 */
const KeySettingsSetting = ({ onOpen }: { onOpen: () => void }) => {
  const t = useTranslate()
  return (
    <SettingCell
      icon={<IconSettingKeyboard />}
      label={t('settingsKeySettings')}
      status={null}
      description={t('settingsKeySettingsDesc')}
      action={<SubPageLink />}
      onClick={onOpen}
    />
  )
}

/** 按键设置：总开关 + 手机模式 / 平板模式下 Enter 与组合键的行为 */
const KeySettingsPage = () => {
  const t = useTranslate()
  const keyCustomizationEnabled = useSettings((state) => state.keyCustomizationEnabled)
  const phoneEnter = useSettings((state) => state.phoneEnterAction)
  const tabletEnter = useSettings((state) => state.tabletEnterAction)
  const tabletCtrlEnter = useSettings((state) => state.tabletCtrlEnterAction)
  const tabletShiftEnter = useSettings((state) => state.tabletShiftEnterAction)
  const tabletAltEnter = useSettings((state) => state.tabletAltEnterAction)
  const enterOptions = [
    { value: 'newline', label: t('keyActionNewline') },
    { value: 'send', label: t('keyActionSend') },
  ]
  const tabletOptions = [
    { value: 'newline', label: t('keyActionNewline') },
    { value: 'send', label: t('keyActionSend') },
    { value: 'none', label: t('keyActionNone') },
  ]
  const disabled = !keyCustomizationEnabled
  return (
    <div className={styles.keySettingsGrid}>
      <div className={styles.keySettingsMaster}>
        <SettingCell
          icon={<IconSettingKeyboard />}
          label={t('keySettingsMaster')}
          status={null}
          description={t('keySettingsMasterDesc')}
          action={
            <button
              type="button"
              role="switch"
              aria-checked={keyCustomizationEnabled}
              aria-label={t('keySettingsMaster')}
              className={clsx(styles.switch, keyCustomizationEnabled && styles.switchOn)}
              onClick={() => setKeyCustomizationEnabled(!keyCustomizationEnabled)}
            >
              <span className={styles.switchKnob} />
            </button>
          }
        />
      </div>
      <div
        className={clsx(
          styles.keySettingsColumn,
          disabled && styles.keySettingsDisabled
        )}
      >
        <GroupTitle label={t('keySettingsPhoneMode')} first />
        <SettingCell
          icon={<IconSettingKeyboard />}
          label={t('keySettingsEnterAction')}
          status={null}
          description={
            keyCustomizationEnabled && phoneEnter === 'send'
              ? t('keySettingsPhoneEnterHelp')
              : undefined
          }
          action={
            <Select
              ariaLabel={t('keySettingsEnterAction')}
              value={phoneEnter}
              options={enterOptions}
              disabled={disabled}
              onChange={(value) => setPhoneEnterAction(value as 'newline' | 'send')}
            />
          }
        />
      </div>
      <div
        className={clsx(
          styles.keySettingsColumn,
          disabled && styles.keySettingsDisabled
        )}
      >
        <GroupTitle label={t('keySettingsTabletMode')} first />
        <SettingCell
          icon={<IconSettingKeyboard />}
          label={t('keySettingsEnterAction')}
          status={null}
          action={
            <Select
              ariaLabel={`${t('keySettingsTabletMode')} ${t('keySettingsEnterAction')}`}
              value={tabletEnter}
              options={enterOptions}
              disabled={disabled}
              onChange={(value) => setTabletEnterAction(value as 'newline' | 'send')}
            />
          }
        />
        <SettingCell
          icon={<IconSettingKeyboard />}
          label={t('keySettingsCtrlEnterAction')}
          status={null}
          action={
            <Select
              ariaLabel={t('keySettingsCtrlEnterAction')}
              value={tabletCtrlEnter}
              options={tabletOptions}
              disabled={disabled}
              onChange={(value) =>
                setTabletCtrlEnterAction(value as 'newline' | 'send' | 'none')
              }
            />
          }
        />
        <SettingCell
          icon={<IconSettingKeyboard />}
          label={t('keySettingsShiftEnterAction')}
          status={null}
          action={
            <Select
              ariaLabel={t('keySettingsShiftEnterAction')}
              value={tabletShiftEnter}
              options={tabletOptions}
              disabled={disabled}
              onChange={(value) =>
                setTabletShiftEnterAction(value as 'newline' | 'send' | 'none')
              }
            />
          }
        />
        <SettingCell
          icon={<IconSettingKeyboard />}
          label={t('keySettingsAltEnterAction')}
          status={null}
          action={
            <Select
              ariaLabel={t('keySettingsAltEnterAction')}
              value={tabletAltEnter}
              options={tabletOptions}
              disabled={disabled}
              onChange={(value) =>
                setTabletAltEnterAction(value as 'newline' | 'send' | 'none')
              }
            />
          }
        />
      </div>
      <div className={styles.keySettingsNote}>{t('keySettingsStabilityNote')}</div>
    </div>
  )
}

/** 界面设置：按「通用 / 语音」分组，减少一级页面长度 */
const InterfaceSettingsPage = () => {
  const t = useTranslate()
  const desktopMode = useSettings((state) => state.desktopMode)
  return (
    <>
      <GroupTitle label={t('settingsGroupGeneral')} first />
      <FontSizeSetting onOpen={() => pushSettingsPage({ key: 'font-size' })} />
      <ThemeSetting />
      <LocaleSetting />
      <ThinkingDisplaySetting />
      <PageMarginSetting />
      {desktopMode ? <TabletUiScaleSetting /> : null}
      <DesktopModeSetting />
      <SettingCell
        icon={<IconSettingElements />}
        label={t('settingsUiElements')}
        status={null}
        description={t('settingsUiElementsDesc')}
        action={<SubPageLink />}
        onClick={() => pushSettingsPage({ key: 'ui-elements' })}
      />
      <GroupTitle label={t('settingsGroupVoice')} />
      <TtsVoiceSetting />
    </>
  )
}

/** 通用设置 → 界面设置（字体、主题、语言、思考过程、朗读音色） */
const InterfaceSetting = ({ onOpen }: { onOpen: () => void }) => {
  const t = useTranslate()
  return (
    <SettingCell
      icon={<IconSettingPalette />}
      label={t('settingsInterface')}
      dataTour="interface-settings"
      status={null}
      description={t('settingsInterfaceDesc')}
      action={<SubPageLink />}
      onClick={onOpen}
    />
  )
}

/** 通用设置 → 用户信息（来源、本地账号、位置）；非本地源只读 */
const ProfileSetting = ({ onOpen }: { onOpen: () => void }) => {
  const t = useTranslate()
  const tourActive = useGuide((state) => state.tour)
  const activeSource = useSources((state) => state.activeSource)
  const activeInfo = useSources(
    (state) => state.sources.find((item) => item.id === state.activeSource) ?? null
  )
  const clientIdentity = useSources((state) => state.identity)
  useLocalProfile((state) => state.identitySource)
  useLocalProfile((state) => state.identityDshId)
  useLocalProfile((state) => state.nickname)
  useLocalProfile((state) => state.avatar)
  const [, setLocalTick] = useState(0)
  useEffect(() => {
    const onChange = () => setLocalTick((value) => value + 1)
    window.addEventListener(LOCAL_ACCOUNTS_EVENT, onChange)
    return () => window.removeEventListener(LOCAL_ACCOUNTS_EVENT, onChange)
  }, [])
  if (tourActive) {
    return (
      <SettingCell
        icon={<IconSettingPerson />}
        label={t('relayIdentityTitle')}
        dataTour="profile"
        status={null}
        description={t('tourDemoUser')}
        action={<SubPageLink />}
        onClick={onOpen}
      />
    )
  }

  if (activeSource !== 'local') {
    // 账号 / 中继下的身份由服务端决定，设置里不能改，只能切回本地
    const dsAccount =
      activeInfo?.kind === 'ds'
        ? clientIdentity?.dsAccounts?.find((item) => parseDsSource(activeInfo.id) === item.accountId)
        : null
    const avatarSource =
      dsAccount?.avatar ||
      localDsAvatarByName(activeInfo?.label || '') ||
      dsAccount?.avatarUrl ||
      activeInfo?.avatarUrl ||
      ''
    return (
      <SettingCell
        icon={
          activeInfo ? (
            <span className={styles.profileMiniAvatar}>
              <RemoteAvatarImage
                src={avatarSource}
                name={activeInfo.label}
                className={styles.profileMiniAvatarImage}
                fallbackClassName={styles.profileMiniAvatarFallback}
              />
            </span>
          ) : (
            <IconSettingPerson />
          )
        }
        label={activeInfo?.label || t('relayIdentityTitle')}
        dataTour="profile"
        status={{ key: 'settingsUserInfoLocked' }}
        action={null}
        disabled
      />
    )
  }
  const localIdentity = resolveLocalIdentity()
  const label = localIdentity.name
  return (
    <SettingCell
      icon={<IconSettingPerson />}
      label={t('relayIdentityTitle')}
      dataTour="profile"
      status={null}
      description={label}
      action={<SubPageLink />}
      onClick={onOpen}
    />
  )
}

/** 用户信息页：只允许 DSH 账号或自定义资料，不再列出中继服务器 */
const ProfileSourceSetting = () => {
  const t = useTranslate()
  const source = useLocalProfile((state) => state.identitySource)
  const dshId = useLocalProfile((state) => state.identityDshId)
  const setIdentity = useLocalProfile((state) => state.setIdentity)
  const accounts = localDshAccounts()
  const selectedDsh =
    source === 'dsh' && dshId && accounts.some((account) => account.id === dshId)
      ? dshId
      : accounts[0]?.id
  const value = source === 'custom' || !selectedDsh ? 'custom' : `dsh:${selectedDsh}`
  const options = [
    ...accounts.map((account) => ({
      value: `dsh:${account.id}`,
      label: account.name,
    })),
    { value: 'custom', label: t('profileCustom') },
  ]

  return (
    <SettingCell
      icon={<IconSettingIdentityCard />}
      label={t('profileSource')}
      status={null}
      description={t('profileSourceDesc')}
      action={
        <Select
          ariaLabel={t('profileSource')}
          value={value}
          options={options}
          onChange={(next) => {
            if (next.startsWith('dsh:')) {
              setIdentity('dsh', next.slice(4))
            } else {
              setIdentity('custom', null)
            }
          }}
        />
      }
    />
  )
}

/** 用户信息页里的本地账号：昵称 + 头像（头像自动裁成正方形并压缩） */
const LocalProfileEditor = () => {
  const t = useTranslate()
  const nickname = useLocalProfile((state) => state.nickname)
  const avatar = useLocalProfile((state) => state.avatar)
  const setNickname = useLocalProfile((state) => state.setNickname)
  const setAvatar = useLocalProfile((state) => state.setAvatar)
  const fileRef = useRef<HTMLInputElement>(null)

  return (
    <div className={styles.profileEditor}>
      <button
        type="button"
        className={styles.profileAvatar}
        onClick={() => fileRef.current?.click()}
        aria-label={t('profileAvatarChange')}
      >
        {avatar ? (
          <img src={avatar} alt="" />
        ) : (
          <span>{(nickname || t('profileLocalDefault')).slice(0, 1).toUpperCase()}</span>
        )}
      </button>
      <div className={styles.profileName}>
        <div className={styles.label}>{t('profileNickname')}</div>
        <input
          className={styles.profileInput}
          value={nickname}
          placeholder={t('profileNicknamePlaceholder')}
          onChange={(event) => setNickname(event.target.value.slice(0, 24))}
        />
      </div>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        className={styles.hiddenFile}
        onChange={async (event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (!file) {
            return
          }
          const data = await readAvatar(file)
          if (data) {
            setAvatar(data)
            showToast({ key: 'profileAvatarSaved' })
          }
        }}
      />
    </div>
  )
}

/** 二级页面入口右侧的箭头（整行都可点，这里只做提示） */
const SubPageLink = () => (
  <span className={styles.subPageLink} aria-hidden>
    ›
  </span>
)

/** 数据管理 → 接口设置 */
const RoutesSetting = ({ onOpen }: { onOpen: () => void }) => {
  const t = useTranslate()
  return (
    <SettingCell
      icon={<IconSettingRoute />}
      label={t('relayRoutesTitle')}
      dataTour="routes"
      status={null}
      description={t('relayRoutesDesc')}
      action={<SubPageLink />}
      onClick={onOpen}
    />
  )
}

/** 数据管理 → 中继服务器 */
const RelaySetting = ({ onOpen }: { onOpen: () => void }) => {
  const t = useTranslate()
  const tourActive = useGuide((state) => state.tour)
  const servers = useRelay((state) => state.servers)
  const description = tourActive
    ? t('tourDemoRelay')
    : servers.length === 0
      ? t('relaySectionDesc')
      : servers.map((server) => server.name || server.url).join('、')
  return (
    <SettingCell
      icon={<IconSettingServer />}
      label={t('relaySectionTitle')}
      dataTour="relay"
      status={null}
      description={description}
      action={<SubPageLink />}
      onClick={onOpen}
    />
  )
}

/** 数据管理 → 压缩图片 */
const CompressSetting = ({ onOpen }: { onOpen: () => void }) => {
  const t = useTranslate()
  const mode = useImageCompress((state) => state.mode)
  const label =
    mode === 'lossless'
      ? t('compressLossless')
      : mode === 'extreme'
        ? t('compressExtreme')
        : mode === 'custom'
          ? t('compressCustom')
          : t('compressBalanced')
  return (
    <SettingCell
      icon={<IconSettingCompress />}
      label={t('settingsImageCompress')}
      status={null}
      description={`${t('settingsImageCompressDesc')} · ${label}`}
      action={<SubPageLink />}
      onClick={onOpen}
    />
  )
}

/** 数据管理 → 聊天图片压缩 */
const ChatCompressSetting = ({ onOpen }: { onOpen: () => void }) => {
  const t = useTranslate()
  return (
    <SettingCell
      icon={<IconSettingImages />}
      label={t('settingsChatCompress')}
      status={null}
      description={t('settingsChatCompressDesc')}
      action={<SubPageLink />}
      onClick={onOpen}
    />
  )
}

/** 分组标题：数据管理里把中继、图片相关的开关收成两块 */
const GroupTitle = ({ label, first }: { label: string; first?: boolean }) => (
  <div className={clsx(styles.groupTitle, first && styles.groupTitleFirst)}>{label}</div>
)

/** v3 Job 的 phase → 文案 */
const PULL_PHASE_KEYS: Record<string, TranslationKey> = {
  planning: 'settingsPullAllPhasePlanning',
  preparing: 'settingsPullAllPhasePreparing',
  transferring: 'settingsPullAllPhaseTransferring',
  uploading: 'settingsPullAllPhaseUploading',
  downloading: 'settingsPullAllPhaseDownloading',
  replaying: 'settingsPullAllPhaseReplaying',
  finalizing: 'settingsPullAllPhaseFinalizing',
  awaiting_upload: 'settingsPullAllPhaseAwaitingUpload',
}

/** v3 Job 的 progress.unit → 单位文案 */
const PULL_UNIT_KEYS: Record<string, TranslationKey> = {
  message: 'settingsPullAllUnitMessage',
  session: 'settingsPullAllUnitSession',
  file: 'settingsPullAllUnitFile',
  byte: 'settingsPullAllUnitByte',
}

/**
 * 数据管理 → 把全部对话拉到本地。
 *
 * v3 起这一步是统一任务：先选来源（中继 / 各 DS 账号），再创建
 * `transfer { from: {source, all: true}, to: {source: 'local'} }`；
 * 进度、冲突确认（`prompts`）与结果都来自 Job，不再走旧的整库同步入口。
 */
const PullAllSetting = () => {
  const t = useTranslate()
  const tourActive = useGuide((state) => state.tour)
  const sources = useSources((state) => state.sources)
  const running = usePullAll((state) => state.running)
  const job = usePullAll((state) => state.job)
  const error = usePullAll((state) => state.error)
  const start = usePullAll((state) => state.start)
  const answer = usePullAll((state) => state.answer)
  const cancel = usePullAll((state) => state.cancel)
  const [picked, setPicked] = useState('')
  // 本地账号启动时不拉中继账号；进到这个页面再补一次账号列表
  useEffect(() => {
    useSources.getState().syncNativeSources()
    if (!useSources.getState().bootstrap) {
      void useSources.getState().connect()
    }
  }, [])
  if (tourActive) {
    return (
      <div className={clsx(styles.cell, styles.pullCell)}>
        <div className={styles.modelHead}>
          <span className={styles.cellIcon}>
            <IconDownloadOutline16 />
          </span>
          <span className={styles.label}>{t('settingsPullAll')}</span>
        </div>
        <div className={styles.pullControls}>
          <div className={styles.pullSelectWrap}>
            <Select
              ariaLabel={t('settingsPullAllSourceLabel')}
              value="tour-demo"
              options={[{ value: 'tour-demo', label: t('tourDemoRelay') }]}
              disabled
              onChange={() => undefined}
            />
          </div>
          <Button variant="outlined" size="m" className={styles.cellButton} disabled>
            {t('settingsPullAllAction')}
          </Button>
        </div>
        <div className={styles.description}>{t('settingsPullAllPickDesc')}</div>
      </div>
    )
  }
  // 本地不需要「拉取」，候选只有中继与各 DS 账号
  const candidates = sources.filter((item) => item.kind !== 'local' && item.enabled)
  const value = candidates.some((item) => item.id === picked) ? picked : (candidates[0]?.id ?? '')

  if (candidates.length === 0) {
    return (
      <SettingCell
        icon={<IconDownloadOutline16 />}
        label={t('settingsPullAll')}
        status={{ key: 'settingsPullAllNoSource' }}
        description={t('settingsPullAllDesc')}
        action={null}
      />
    )
  }

  const progress = job?.progress
  const done = progress?.done ?? 0
  const total = progress?.total ?? 0
  const unit = progress?.unit ? t(PULL_UNIT_KEYS[progress.unit] ?? 'settingsPullAllUnitMessage') : ''
  const percent =
    typeof progress?.percent === 'number'
      ? Math.max(0, Math.min(100, Math.round(progress.percent)))
      : total > 0
        ? Math.round((done / total) * 100)
        : null
  const phase = t(PULL_PHASE_KEYS[job?.phase ?? 'planning'] ?? 'settingsPullAllPhasePlanning')
  const result = job?.result
  const errors = result?.errors ?? []
  const prompt =
    job?.status === 'awaiting_input'
      ? (job.prompts?.find((item) => item.options.length > 0) ?? null)
      : null

  let note: { text: string; error?: boolean } | null = null
  if (error) {
    note = { text: error, error: true }
  } else if (job?.status === 'error') {
    note = {
      text: t('settingsPullAllError', {
        message: job.error?.message || t('settingsPullAllFailed'),
      }),
      error: true,
    }
  } else if (job?.status === 'cancelled') {
    note = { text: t('settingsPullAllJobCancelled') }
  } else if (job?.status === 'done') {
    // 与「复制到本机 / 推送服务器」共用同一句完成文案与计数口径
    const toast = copyOutcomeToast({
      ...emptyCopyOutcome(),
      created: Number(result?.created) || 0,
      updated: Number(result?.updated) || 0,
      skipped: Number(result?.skipped) || 0,
      failed: Number(result?.failed) || 0,
      missingFiles: Number(result?.missingFiles) || 0,
    })
    note = { text: t(toast.key, toast.params) }
  } else if (running || job) {
    note = {
      text:
        percent === null
          ? t('settingsPullAllProgressNoPercent', { phase, done, total, unit })
          : t('settingsPullAllProgressLine', {
              phase,
              done,
              total,
              unit,
              percent,
            }),
    }
  }

  return (
    <div className={clsx(styles.cell, styles.pullCell)}>
      <div className={styles.modelHead}>
        <span className={styles.cellIcon}>
          <IconDownloadOutline16 />
        </span>
        <span className={styles.label}>{t('settingsPullAll')}</span>
      </div>
      <div className={styles.pullControls}>
        <div className={styles.pullSelectWrap}>
          <Select
            ariaLabel={t('settingsPullAllSourceLabel')}
            value={value}
            options={candidates.map((item) => ({
              value: item.id,
              label: item.kind === 'relay'
                ? t('settingsPullRelayApi')
                : `${isNativeDsSource(item.id) ? t('settingsPullPrefixLocal') : t('settingsPullPrefixRelay')}${item.label}`,
            }))}
            disabled={running}
            onChange={setPicked}
          />
        </div>
        <Button
          variant="outlined"
          size="m"
          className={styles.cellButton}
          disabled={running || !value}
          onClick={() => void start(value)}
        >
          {running ? t('settingsPullAllRunning') : t('settingsPullAllAction')}
        </Button>
      </div>
      <div className={styles.description}>{t('settingsPullAllPickDesc')}</div>
      {note ? (
        <div className={clsx(styles.description, note.error && styles.error)}>{note.text}</div>
      ) : null}
      {running && percent !== null ? (
        <div className={styles.pullProgress}>
          <div className={styles.progressTrack}>
            <div className={styles.progressFill} style={{ width: `${percent}%` }} />
          </div>
          <span className={styles.progressText}>{percent}%</span>
        </div>
      ) : null}
      {running ? (
        <button type="button" className={styles.pullCancel} onClick={cancel}>
          {t('settingsPullAllCancel')}
        </button>
      ) : null}
      {prompt ? (
        <div className={styles.pullPrompt}>
          <div className={styles.pullPromptTitle}>{prompt.title}</div>
          {prompt.message ? <div className={styles.description}>{prompt.message}</div> : null}
          <div className={styles.pullPromptActions}>
            {prompt.options.map((option) => (
              <Button
                key={option.id}
                variant={
                  option.style === 'danger'
                    ? 'danger'
                    : option.style === 'primary'
                      ? 'primary'
                      : 'outlined'
                }
                size="m"
                onClick={() => void answer(prompt.id, option.id)}
              >
                {option.label}
              </Button>
            ))}
          </div>
        </div>
      ) : null}
      {errors.length > 0 ? (
        <ul className={styles.pullErrors}>
          {errors.slice(0, 3).map((item, index) => (
            <li key={`${item.code ?? 'error'}-${index}`}>{item.message}</li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/** 数据管理 → 中继服务器：所有中继功能都用这一台；可选「禁用」关闭全部中继功能 */
const RelayServerSetting = () => {
  const t = useTranslate()
  const tourActive = useGuide((state) => state.tour)
  const servers = useRelay((state) => state.servers)
  const syncServerId = useRelay((state) => state.syncServerId)
  const setSyncServer = useRelay((state) => state.setSyncServer)
  if (tourActive) {
    return (
      <SettingCell
        icon={<IconSettingSync />}
        label={t('settingsSyncServer')}
        status={null}
        description={t('settingsSyncServerDesc')}
        action={
          <Select
            ariaLabel={t('settingsSyncServer')}
            value="tour-demo"
            options={[{ value: 'tour-demo', label: t('tourDemoRelay') }]}
            onChange={() => undefined}
          />
        }
      />
    )
  }
  if (servers.length === 0) {
    return null
  }
  // 未显式选择时与 syncServer() 保持一致：用配置里的第一台
  const active = servers.find((server) => server.id === syncServerId) ?? servers[0]
  const options = [
    ...servers.map((server) => ({ value: server.id, label: server.name })),
    { value: SYNC_DISABLED, label: t('relayTargetDisabled') },
  ]
  return (
    <SettingCell
      icon={<IconSettingSync />}
      label={t('settingsSyncServer')}
      status={null}
      description={t('settingsSyncServerDesc')}
      action={
        <Select
          ariaLabel={t('settingsSyncServer')}
          value={syncServerId === SYNC_DISABLED ? SYNC_DISABLED : active.id}
          options={options}
          onChange={(id) => setSyncServer(id)}
        />
      }
    />
  )
}

const SettingCell = ({
  icon,
  label,
  description,
  status,
  hint,
  action,
  className,
  disabled = false,
  onClick,
  dataTour,
}: {
  icon?: ReactNode
  label: ReactNode
  description?: string
  status: Status
  hint?: string
  action: ReactNode
  className?: string
  /** 置灰不可用：不响应点击，也不显示可点样式 */
  disabled?: boolean
  /** 整行可点：二级页面的入口别再让用户去点那个小箭头 */
  onClick?: () => void
  /** 界面引导定位用 */
  dataTour?: string
}) => {
  const t = useTranslate()
  const statusText = status
    ? t(status.key, status.reason ? { message: t(status.reason) } : status.params)
    : description
  const content = (
    <>
      {icon ? <span className={styles.cellIcon}>{icon}</span> : null}
      <div className={styles.text}>
        <div className={styles.label}>{label}</div>
        {statusText ? (
          <div
            className={clsx(
              styles.description,
              hint && styles.descriptionLine,
              status?.error && styles.error
            )}
          >
            <span>{statusText}</span>
            {hint ? <span className={styles.descriptionHint}>{hint}</span> : null}
          </div>
        ) : null}
      </div>
      {action ? <div className={styles.action}>{action}</div> : null}
    </>
  )
  if (onClick && !disabled) {
    return (
      <button
        type="button"
        className={clsx(styles.cell, styles.row, styles.cellClickable, className)}
        data-tour={dataTour}
        onClick={onClick}
      >
        {content}
      </button>
    )
  }
  return (
    <div
      className={clsx(styles.cell, styles.row, className, disabled && styles.cellDisabled)}
      data-tour={dataTour}
    >
      {content}
    </div>
  )
}

/** 选文件后先提示覆盖；确认后才检查文件并执行导入，任何错误都提示导入失败。 */
/** 导入 = 覆盖：用选中文件替换本地全部会话与附件。 */
const ImportHistory = ({
  historyImport,
  disabled,
}: {
  historyImport: ReturnType<typeof useHistoryImport>
  disabled: boolean
}) => {
  const t = useTranslate()
  const inputRef = useRef<HTMLInputElement>(null)

  return (
    <SettingCell
      icon={<IconUploadOutline14 />}
      label={t('settingsImportLocalHistory')}
      description={t('settingsImportLocalHistoryDesc')}
      status={historyImport.status}
      action={
        <>
          <Button
            variant="outlined"
            size="m"
            className={clsx(styles.cellButton, styles.uploadButton)}
            disabled={disabled || historyImport.busy || historyImport.reading}
            onClick={() => historyImport.pick(() => inputRef.current?.click())}
          >
            <IconUploadOutline14 />
            {t('upload')}
          </Button>
          <input
            ref={inputRef}
            type="file"
            accept=".zip,application/zip,application/x-zip-compressed"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) {
                historyImport.select(file)
              }
            }}
          />
        </>
      }
    />
  )
}

/** 将全部会话及图片导出为 ZIP 文件并下载 */
const ExportHistory = ({ disabled }: { disabled: boolean }) => {
  const t = useTranslate()
  const empty = useChatStore((state) => state.sessions.length === 0)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<Status>(null)

  const onExport = async () => {
    setBusy(true)
    setStatus(null)
    try {
      const { name, blob } = await exportHistory()
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = name
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
    } catch (error) {
      setStatus(errorStatus('historyExportFailed', error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingCell
      icon={<IconDownloadOutline16 />}
      label={t('settingsExportLocalHistory')}
      description={t('settingsExportLocalHistoryDesc')}
      status={status}
      action={
        <Button
          variant="outlined"
          size="m"
          className={styles.cellButton}
          disabled={disabled || busy || empty}
          onClick={() => void onExport()}
        >
          <IconDownloadOutline16 />
          {t('exportAllDownload')}
        </Button>
      }
    />
  )
}
