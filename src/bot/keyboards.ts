import { Markup } from "telegraf";
import { translate, type Language } from "../i18n/index.js";

export function mainMenu(language: Language, connected: boolean) {
  return Markup.inlineKeyboard([
    [Markup.button.callback(translate(language, "profiles"), "ui:profiles")],
    [Markup.button.callback(translate(language, "addProfile"), "ui:add-profile")],
    [connected
      ? Markup.button.callback(translate(language, "sync"), "ui:sync")
      : Markup.button.callback(translate(language, "connectGoogle"), "ui:connect-google")],
    [Markup.button.callback(translate(language, "settings"), "ui:settings"), Markup.button.callback(translate(language, "help"), "ui:help")],
  ]);
}

export function backButton(language: Language, callback = "ui:home") {
  return Markup.inlineKeyboard([[Markup.button.callback(translate(language, "back"), callback)]]);
}
