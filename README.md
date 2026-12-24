# homebridge-neosmartblinds

NEO Smart Blinds for Homebridge, using a NEO Smart Controller.

- Open, close and set a percentage.
- Battery level, charging and low-battery alert, for motors that report it in the NEO app.
- Real position for the same motors, including after using the remote.
- Optional Favorite and Stop buttons.

Commands go to the controller over your home network. Your NEO account is used only to read your shade list, battery and position.

## Setup

1. Install this version from GitHub. It isn't on npm, so searching for it in Homebridge won't find it. In the Homebridge UI, open the terminal and run:

   ```
   npm install github:aRamadi/homebridge-neosmartblinds
   ```

   Then open the plugin's settings.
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

This is a fork of [homebridge-smartshades](https://github.com/jvmahon/homebridge-smartshades) by jvmahon.
