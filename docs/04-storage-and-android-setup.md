# Storage and camera setup

Start with [Installation](../INSTALLATION.md) on the computer you want to use. It covers [iPhone and Android connections](../INSTALLATION.md#connect-a-video-source), a hands-on test checklist, and troubleshooting. Open that same computer’s browser.

## Cameras

- **Built-in camera or USB webcam:** Choose **This device’s camera**, select **Turn on camera**, and allow access in your browser. No camera driver configuration is needed in FrameShift. If the device is not detected, first check that it works in another app, close that app, then return to FrameShift.
- **Network camera or Android phone used as a camera:** Use your camera’s or streaming app’s direct RTSP or HTTP/HTTPS video address. The computer running FrameShift and the camera normally need to be on the same network. Choose **Network camera**, paste the direct video address, and select **Connect camera**. A camera settings page or a video-sharing page is not a direct feed. FrameShift stays local; you do not need to expose the camera or the app to the internet.
- **Video already saved on your phone:** Copy the file to the computer, then select **Video file**.

FrameShift stays on the host computer when using Android as a camera. It does not install a server or app on the phone. A local HTTP MJPEG or RTSP test publisher can validate the host side of this workflow, including reconnects, without a phone. It cannot validate a particular camera app, permissions, Wi-Fi, or how the phone behaves when the screen locks. For RTSP cameras, a shorter keyframe interval helps reduce the wait for the first picture.

## Vault

- Vault media persists across restarts in `~/.local/share/frameshift` unless a different data directory is configured. The 10 GiB quota stops recording without deleting older media. Delete or download files from **Vault**.
- Recordings contain either enhanced preview or Original decoded video, without sound. FFmpeg writes H.264 in roughly five-minute segments. Without it, the fallback MP4 may be downloadable but not playable in the browser.
- A saved comparison contains the unenhanced inspection crop (`raw_crop.png`), matching original comparison (`original_preview.png`), CPU result (`enhanced.png`), optional AI result (`ai.png`), and metadata. The crop comes from decoded pixels retained separately from the preview, within the inspection size limit. It is not an original camera bitstream.