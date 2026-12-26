# Web Surfer

Web Surfer runs a private browser on your Windows PC and lets you use it from a tab in any other browser, including on your phone. Each session starts as a blank slate and gets cleared when you close it, so nothing you do sticks around afterward.

## Getting started

Download `WebSurfer.zip` from the Releases page and extract the whole thing to a folder. The ZIP already includes the browser and everything else it needs, so there's nothing to install. When you're ready, double-click `Start Web Surfer.bat`. It first asks whether you want to use Web Surfer from other devices through Tailscale, and if you only plan to use it on this PC, press `N`. Then open `http://127.0.0.1:8787` in your browser and start browsing. Keep the Web Surfer window open while you use it, and press `Ctrl+C` in that window when you want to stop.

## Using it from your phone or another PC

To reach Web Surfer from another device, install Tailscale on both your PC and that device and sign in to the same account on each. The next time you start Web Surfer, press `Y` when it asks about Tailscale, and it will set things up for you. After that, press `A` on later starts since the setting stays on. On your phone, open the HTTPS address that Tailscale gives you and start typing in the search box.

The first time a new device connects, the Web Surfer window on your PC asks whether to let it in and shows the device's name, model and address. Type `y` to allow it or `n` to block it. Allowed devices are remembered, so you only have to answer once. If you want to take access away later, type `devices` in the window and then the number of the device you want to remove.

## Everyday use

Web Surfer works like a normal browser with tabs and bookmarks. It blocks ads, and it stops sites known for malware, phishing or scams before they load. History is only saved if you turn it on. You can switch between dark and light mode from the menu, and video and audio play through the stream. On a phone, tapping, swiping, pinching and holding work the way they do in the phone's own browser. If a YouTube video stalls, paste its link into the address bar and choose Play on this device to watch it directly on your phone instead.

## If something goes wrong

Run `Troubleshoot Web Surfer.bat` to check that everything in the folder is intact and working. Some antivirus programs flag the launcher by mistake because the script isn't signed, but it doesn't contain anything harmful, and you can open it in Notepad to see exactly what it does. If yours blocks it, add the Web Surfer folder to its exceptions list. `READ ME FIRST.txt` in the download covers these steps and the rest of the details. If issues continue happening, check your antivirus's documentation or support resources for more help.

Web Surfer runs on 64-bit Windows 10 and 11, and Linux support is planned.

## License

Web Surfer is free to use under the Apache 2.0 license. The bundled browser, Node.js and fonts keep their own licenses, which you can find in the `app` folder.
