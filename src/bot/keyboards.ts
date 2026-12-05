import { Markup } from "telegraf";
import { translate, type Language, type TranslationKey } from "../i18n/index.js";

const icons: Partial<Record<TranslationKey, string>> = {
  profiles: "📚",
  addProfile: "➕",
  googleMenu: "📅",
  connectGoogle: "🔗",
  manageCalendars: "📂",
  openGoogle: "🔗",
  disconnectGoogle: "🔌",
  settings: "⚙️",
  language: "🌐",
  help: "❔",
  sync: "🔄",
  renameCalendar: "✏️",
  restoreHidden: "↩️",
  recoverEvent: "↩️",
  keepDeleted: "✖️",
  rebuildCalendar: "🛠",
  unlinkProfile: "🗑",
  confirm: "✅",
  cancel: "✖️",
  back: "⬅️",
};

export function buttonLabel(language: Language, key: TranslationKey) {
  const icon = icons[key];
  return icon ? `${icon} ${translate(language, key)}` : translate(language, key);
}

export function button(language: Language, key: TranslationKey, callback: string) {
  return Markup.button.callback(buttonLabel(language, key), callback);
}

export function mainMenu(language: Language) {
  return Markup.inlineKeyboard([
    [button(language, "profiles", "ui:profiles"), button(language, "googleMenu", "ui:google")],
    [button(language, "settings", "ui:settings"), button(language, "help", "ui:help")],
  ]);
}

export function backButton(language: Language, callback = "ui:home") {
  return Markup.inlineKeyboard([[button(language, "back", callback)]]);
}
