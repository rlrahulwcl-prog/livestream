<h1 align="center">PROFESSIONAL PHOTOGRAPHERS</h1>

<p align="center">
A self-hosted, federated video and live streaming platform, using P2P directly in the web browser.
</p>

<p align="center">
  <strong><a href="#package-create-your-own-instance">Create an instance</a></strong>
  | <strong><a href="#contact">Contact</a></strong>
  | <strong><a href="SECURITY.md">Report a vulnerability</a></strong>
</p>

> **PROFESSIONAL PHOTOGRAPHERS is a modified version of [PeerTube](https://github.com/Chocobozzz/PeerTube),**
> created by [Framasoft](https://framasoft.org) and the PeerTube contributors.
> It has been modified by Scellent Team since December 2026.
> PROFESSIONAL PHOTOGRAPHERS is not developed, endorsed or supported by Framasoft or the PeerTube project:
> please report PROFESSIONAL PHOTOGRAPHERS issues to us, not to them.

Introduction
----------------------------------------------------------------

PROFESSIONAL PHOTOGRAPHERS is a free, decentralized and federated video platform, an alternative to platforms that centralize our data and attention.
Upload videos, stream lives, and let viewers follow channels from PROFESSIONAL PHOTOGRAPHERS or from the Fediverse (Mastodon and others).

PROFESSIONAL PHOTOGRAPHERS is based on PeerTube `develop` as of December 2026 (version 9.0.1 and later fixes). Its changes are:

* PROFESSIONAL PHOTOGRAPHERS branding: name, logo and icons
* Deployment from this repository with Docker (see [support/docker/production/README.md](support/docker/production/README.md))
* Fixes ported from upstream PeerTube: see the commits marked `cherry picked from commit` in the history

:sparkles: Features
----------------------------------------------------------------

### Video streaming, even in live!

Upload your videos, and they stream anywhere. Add a description and some tags and your video is discoverable by the entire video fediverse,
not just your instance. You can even embed a player on your website.
Start livestreaming from your favorite client (RTMP), and even host permanent streams.

### Keep in touch with video creators

Follow channels from PROFESSIONAL PHOTOGRAPHERS or really any other place: from the Fediverse (Mastodon, Pleroma, and plenty others), or with good ol' RSS.

### An interface to call home

Users and administrators decide what their experience is like: colors, which instances to list, plugins and themes.

### Communities that help each other

Visitors share the load with P2P (WebRTC), and instances can help each other by caching one another's videos.
Content creators can add a support button linking to their donation accounts.

:raised_hands: Contributing
----------------------------------------------------------------

Bug reports and pull requests are welcome on [our GitHub repository](https://github.com/rlrahulwcl-prog/livestream).

If an issue also exists in PeerTube itself, you can report it upstream following the
[PeerTube contributing guide](https://github.com/Chocobozzz/PeerTube/blob/develop/.github/CONTRIBUTING.md).

<a name="contact"></a>
:speech_balloon: Contact
----------------------------------------------------------------

Scellent Team: [scellentteam@gmail.com](mailto:scellentteam@gmail.com)

:package: Create your own instance
----------------------------------------------------------------

The recommended way is Docker, built from this repository: see [support/docker/production/README.md](support/docker/production/README.md).

A manual (non Docker) installation is described in [support/doc/production.md](support/doc/production.md).

:book: Documentation
----------------------------------------------------------------

PROFESSIONAL PHOTOGRAPHERS works like PeerTube, so most of the [PeerTube documentation](https://docs.joinpeertube.org) applies:

* [User documentation](https://docs.joinpeertube.org/use/setup-account)
* [Admin documentation](https://docs.joinpeertube.org/admin/following-instances)
* [Tools documentation](https://docs.joinpeertube.org/maintain/tools)
* [Architecture](https://docs.joinpeertube.org/contribute/architecture)
* REST API: OpenAPI 3.0.0 schema in [support/doc/api/openapi.yaml](support/doc/api/openapi.yaml)
* [ActivityPub documentation](https://docs.joinpeertube.org/api/activitypub)

## License

Copyright (C) 2015-2027 PeerTube Contributors (see [CREDITS.md](/CREDITS.md))

Copyright (C) 2026 Scellent Team (modifications)

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published
by the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.

PeerTube is a project of [Framasoft](https://framasoft.org). The PeerTube name refers to that project only and is used here to credit it.
