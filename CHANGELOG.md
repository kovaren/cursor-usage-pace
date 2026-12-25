# Changelog

## Unreleased

### Changed

- Cursor is now called Grok Build, so the extension is now "Grok Build Usage Pace". Your settings and keyboard shortcuts keep working: the `cursorUsagePace.*` names are unchanged.
- The usage tracks now use Grok Build's own names: "Auto + Composer" is now "Cursor Models", and "API" is now "Other Models". The status bar shows them as `Cursor` and `Other`.

## 0.4.2

### Fixed

- Works again on Cursor 3.27 and newer. Cursor now encrypts the access token it stores on disk, which broke the extension with "Could not parse access token: Token does not look like a JWT". The extension now decrypts the token on Windows, macOS and Linux. Older Cursor versions with an unencrypted token work as before. ([#1](https://github.com/kovaren/cursor-usage-pace/issues/1))

### Note for macOS users

After updating, macOS asks whether to allow access to the Keychain item "Cursor Safe Storage". This is the key Cursor uses to encrypt the token, and the extension needs it to read your usage. Click **Allow**; you'll be asked once per window. Avoid **Always Allow**, which lets any program that uses the `security` command read Cursor's key without asking. Windows and Linux users normally see no prompt.
