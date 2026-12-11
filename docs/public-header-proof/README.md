# Public header screenshots

Before captures show the currently deployed site before this branch. After captures show the production build of this branch at the requested viewport sizes.

Browser checks at desktop (`1280×800`), tablet (`768×844`), and mobile (`390×844`) confirmed `document.documentElement.scrollWidth <= innerWidth`, Daylight background `rgb(250, 250, 250)`, ink `rgb(20, 21, 24)`, the shared tagline and `Services`, `Guides`, `Start` links. The tagline computes to weight `400`, normal letter spacing, and normal font features. At tablet width, each route's wordmark starts at `24px` and the nav rows share the same vertical position. `/start` has no header command button and keeps its single hero command button.

| Route | Before desktop | After desktop | After tablet | Before mobile | After mobile |
| --- | --- | --- | --- | --- | --- |
| `/` | ![Before home desktop](before-home-desktop.png) | ![After home desktop](after-home-desktop.png) | ![After home tablet](after-home-tablet.png) | ![Before home mobile](before-home-mobile.png) | ![After home mobile](after-home-mobile.png) |
| `/start` | ![Before start desktop](before-start-desktop.png) | ![After start desktop](after-start-desktop.png) | ![After start tablet](after-start-tablet.png) | ![Before start mobile](before-start-mobile.png) | ![After start mobile](after-start-mobile.png) |
| `/services` | ![Before services desktop](before-services-desktop.png) | ![After services desktop](after-services-desktop.png) | ![After services tablet](after-services-tablet.png) | ![Before services mobile](before-services-mobile.png) | ![After services mobile](after-services-mobile.png) |
