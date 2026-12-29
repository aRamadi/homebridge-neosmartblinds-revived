# NEOSmartBlinds

[![certified-by-homebridge](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/homebridge/plugins/latest/assets/badges/homebridge-neosmartblinds-revived.json&style=for-the-badge&logo=homebridge&logoColor=white)](https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge)

NEO Smart Blinds for Homebridge, using a NEO Smart Controller.

- Open, close and set a percentage.
- Battery level, charging and low-battery alert, for motors that report it in the NEO app.
- Real position for the same motors, including after using the remote.
- Optional Favorite and Stop buttons.
- One command for the whole room when all its shades are told to do the same thing, so they start together.

Commands go to the controller over your home network. Your NEO account is used only to read your shade list, battery and position.

## About this fork

This is a fork of [homebridge-smartshades](https://github.com/jvmahon/homebridge-smartshades) by jvmahon, which was last released in 2022. It has been rewritten and is published as a separate plugin.

The original was made for shades that can't report back. It opens and closes them, and shows them as half open about 20 seconds later because it can't know where they are. This version adds:

- Battery level, charging and low-battery alerts
- The shade's real position, and moving to a percentage
- Shades found through your NEO account, including new and renamed ones, instead of being typed in by hand
- Whole-room commands, and Favorite and Stop buttons
- The motor type, device ID and firmware version in the accessory details
- Finding the controller again if its address changes

## Do I need this if I have Matter?

NEO controllers with Matter support can connect to Apple Home without Homebridge. If you only want to open, close and set a percentage, Matter is simpler and doesn't need this plugin or your NEO login.

| | Matter | This plugin |
|---|---|---|
| Open, close, set a percentage | Yes | Yes |
| Battery level and low-battery alert | No | Yes |
| Charging status | No | Yes |
| Favorite and Stop buttons | No | Optional |
| Needs Homebridge | No | Yes |
| Needs your NEO account | No | For battery, charging and real position |

The Matter column is what I saw in Apple Home with my own controller in December 2026. NEO may add to it later.

Battery and charging update when a shade reports, which is when it moves and sometimes in between. After plugging in a charger, move the shade a little to refresh it.

## Setup

1. In Homebridge, search for `homebridge-neosmartblinds-revived` under Plugins and install it, then open its settings.
2. Enter your NEO account email and password. They are stored in Homebridge's `config.json`.
3. Save and restart Homebridge. Your shades are found automatically.

If your shades are already in Apple Home through Matter, they'll appear twice. Remove the Matter controller from Apple Home once these work.

## Without an account

Enter the controller's IP address and add shades by hand under Advanced, using the blind code and motor type from the NEO app. Battery and real position aren't available this way. With a controller ID, commands use HTTP and errors are logged. Without one, they use TCP, which can't report errors.

Coming from `homebridge-smartshades`? Change `"platform": "NEOShades"` to `"platform": "NEOSmartBlinds"` in `config.json` and remove the old plugin. The other settings keep working, but shades from version 1 are added to HomeKit as new accessories.

## Percentages

These motors move to a percentage themselves: `no`, `db`, `ra`, `rb`, `ap`, `bl`, `mb`, `jo`. For others, add the shade by hand with the seconds a full trip takes, and the plugin times the movement. Without that, they only open or close.

## Limits

Battery and position come from the service behind the NEO app, which isn't a published API and could change. Shade control doesn't depend on it.

## Credits

Thanks to jvmahon, who wrote the original [homebridge-smartshades](https://github.com/jvmahon/homebridge-smartshades).

This is an unofficial plugin and isn't connected to NEO Smart Blinds.
