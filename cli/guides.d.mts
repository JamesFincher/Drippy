export const DRIPPY_VERSION: string;
export const BLOOD_VERSION: string;
export const GUIDE_TOPIC_NAMES: readonly string[];
export const GUIDE_TOPICS: Record<string, { summary: string; body: string }>;
export function renderGuideList(): string;
export function renderGuideTopic(topic: string): string;
export function renderLlmsFullTxt(): string;
export function renderInstallSh(): string;
export function renderSkillMd(): string;
