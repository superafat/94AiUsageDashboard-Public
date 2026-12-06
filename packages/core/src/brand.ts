export const PRODUCT_NAME_EN = '94AiUsageDashboard';
export const PRODUCT_NAME_ZH = '蜂神榜 Ai 額度儀表板';
export const APP_VERSION = '0.1.5';

interface ReleaseCopy {
  title: string;
  highlights: readonly string[];
  details?: readonly string[];
}

export interface ReleaseNoteEntry extends ReleaseCopy {
  version: string;
  date: string;
  english: ReleaseCopy;
}

export const RELEASE_NOTES: readonly ReleaseNoteEntry[] = [
  {
    version: '0.1.5',
    title: '更完整的本機用量、通知與安全自架體驗',
    date: '2026-12-06',
    english: {
      title: 'Richer local usage, notifications and safer self-hosting',
      highlights: [
        'Review up to 180 days of daily usage from supported local sources.',
        'Choose which provider families appear and receive browser quota notifications.',
        'Use a clearer bilingual welcome, synthetic demo and version-pinned AI install guide.',
        'Keep reset-credit transport paired, signed, explicitly enabled and fail-closed.',
      ],
      details: ['Real reset-credit consumption remains disabled and requires separate owner approval for every use.'],
    },
    highlights: [
      '支援來源可檢視最多 180 天的本機每日用量彙總',
      '可選擇要顯示的 Provider 類別，並接收瀏覽器額度通知',
      '改善雙語公開首頁、合成資料展示與固定版本的 AI 安裝指引',
      '重置券傳輸維持配對、簽章、明確啟用與失敗即關閉的安全設計',
    ],
    details: [
      '真實重置券消耗仍維持停用，且每次使用都需要業主另行核准',
    ],
  },
  {
    version: '0.1.3',
    title: '正確性、帳號隔離與同步可靠性強化',
    date: '2026-09-10',
    english: {
      title: 'More reliable quota and sync',
      highlights: [
        'See when quota data is out of date.',
        'Keep accounts and data sources isolated during sync.',
        'See usage dates and non-percentage quotas as reported.',
        'Spot missing sources and invalid timestamps in diagnostics.',
      ],
      details: ['Reset credits are view-only in this release.'],
    },
    highlights: [
      '修正額度資料的新鮮度與過期判定，避免舊資料看起來像最新狀態',
      '強化不同帳號與資料來源之間的隔離，並改善多來源同步穩定性',
      '修正歷史資料日期語意與非百分比額度顯示，讓統計結果更符合實際資料',
      '改善診斷判定，避免零來源或異常時間資料被誤判為正常',
    ],
    details: [
      'Reset 券在此版本維持唯讀顯示，不提供消耗操作',
    ],
  },
  {
    version: '0.1.2',
    title: '首次公開 Self-hosted 版本',
    date: '2026-09-06',
    english: {
      title: 'First public self-hosted release',
      highlights: [
        'Self-host your AI quota and usage dashboard.',
        'Review 1-day, 7-day and 30-day usage history.',
        'Follow guides for Mac installation, diagnostics and removal.',
        'AI provider credentials stay on your Mac.',
      ],
    },
    highlights: [
      '提供可自行部署的 AI 額度與使用量儀表板',
      '支援 1 天、7 天與 30 天使用歷史檢視',
      '提供 Mac 安裝、診斷、隱私、疑難排解與解除安裝指引',
      'Provider 登入憑證保留在使用者自己的 Mac，不放進網站前端',
    ],
  },
];
