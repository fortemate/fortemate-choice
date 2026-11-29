/** Resolve only the artifact emitted by this build, never a stale output directory. */
export function hostingArtifactFromBuild(output) {
	const versions = new Set(
		[...output.matchAll(/(?:^|\s)(?:\.\/)?\.cloudflare\/output\/(v[01])\//gm)].map(
			(match) => match[1],
		),
	);
	if (versions.size !== 1) {
		throw new Error('Hosting build did not identify exactly one supported Cloudflare output');
	}
	return `.cloudflare/output/${[...versions][0]}`;
}
