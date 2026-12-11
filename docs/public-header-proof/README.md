# Public header screenshots

Before captures show the currently deployed site before this branch. After captures show the production build of this branch at the requested viewport sizes.

The after browser checks confirmed `document.documentElement.scrollWidth <= innerWidth`, Daylight background `rgb(250, 250, 250)`, ink `rgb(20, 21, 24)`, the shared tagline, and the `Services`, `Guides`, `Start` links on all routes. `/start` has no header command button and keeps its single hero command button. The `/`, `/start`, and `/services` desktop wordmark positions match; their nav starts within two pixels.

| Route | Before desktop | After desktop | Before mobile | After mobile |
| --- | --- | --- | --- | --- |
| `/` | ![Before home desktop](before-home-desktop.png) | ![After home desktop](after-home-desktop.png) | ![Before home mobile](before-home-mobile.png) | ![After home mobile](after-home-mobile.png) |
| `/start` | ![Before start desktop](before-start-desktop.png) | ![After start desktop](after-start-desktop.png) | ![Before start mobile](before-start-mobile.png) | ![After start mobile](after-start-mobile.png) |
| `/services` | ![Before services desktop](before-services-desktop.png) | ![After services desktop](after-services-desktop.png) | ![Before services mobile](before-services-mobile.png) | ![After services mobile](after-services-mobile.png) |
