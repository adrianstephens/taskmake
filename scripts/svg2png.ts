import sharp from 'sharp';

// Function to convert SVG to PNG
async function convertSvgToPng(svgPath: string, pngPath: string) {
	try {
		await sharp(svgPath)
			.resize(256, 256)
			.composite([{
				input: {
					create: {
						width: 256,
						height: 256,
						channels: 4,
						background: { r: 255, g: 128, b: 64 }
					}
				}//, blend: 'in'
			}])
			.png() // Convert to PNG
			.toFile(pngPath); // Save the output
		console.log(`Converted ${svgPath} to ${pngPath}`);
	} catch (error) {
		console.error(`Error converting ${svgPath}:`, error);
	}
}

convertSvgToPng(process.argv[2], process.argv[3]);
