// comfyui-agent-panel addition (not part of three.js): the agent surface of the
// three.js tab. The panel loads this editor same-origin in an iframe and calls
// window.cmcpAgent directly (web/js/cmcp-three-ui.js), so no postMessage layer.

import * as THREE from 'three';
import * as Commands from './commands/Commands.js';

const AsyncFunction = Object.getPrototypeOf( async function () {} ).constructor;
let lookRenderer = null;

function editorReady() {

	return new Promise( ( resolve ) => {

		const check = () => window.editor ? resolve( window.editor ) : setTimeout( check, 50 );
		check();

	} );

}

function summary( editor ) {

	const objects = [];
	editor.scene.traverse( ( o ) => {

		if ( o === editor.scene || objects.length >= 200 ) return;
		objects.push( {
			name: o.name, type: o.type, uuid: o.uuid,
			position: o.position.toArray().map( ( v ) => + v.toFixed( 3 ) ),
			parent: o.parent === editor.scene ? null : o.parent?.name || o.parent?.uuid,
		} );

	} );
	return { name: editor.scene.name, count: objects.length, objects, selected: editor.selected?.name ?? null };

}

// Pixels from a small renderer of its own, so a look works whether the viewport
// runs WebGL or WebGPU. Shows the scene from the viewport camera, without helpers.
// reversedDepthBuffer matches the editor: its camera spans near 0.001 to far 1e10,
// which a standard depth buffer cannot resolve (the ground hides everything).
function look( editor, maxSize = 1024 ) {

	const view = document.getElementById( 'viewport' );
	const w0 = view?.offsetWidth || 1280, h0 = view?.offsetHeight || 720;
	const k = Math.min( 1, maxSize / Math.max( w0, h0 ) );
	const w = Math.max( 1, Math.round( w0 * k ) ), h = Math.max( 1, Math.round( h0 * k ) );
	if ( lookRenderer === null ) lookRenderer = new THREE.WebGLRenderer( { antialias: true, preserveDrawingBuffer: true, reversedDepthBuffer: true } );
	lookRenderer.setSize( w, h, false );
	lookRenderer.setClearColor( editor.scene.background?.isColor ? editor.scene.background : 0x333333 );
	const camera = editor.viewportCamera;
	const aspect = camera.aspect;
	if ( camera.isPerspectiveCamera ) { camera.aspect = w / h; camera.updateProjectionMatrix(); }
	lookRenderer.render( editor.scene, camera );
	if ( camera.isPerspectiveCamera ) { camera.aspect = aspect; camera.updateProjectionMatrix(); }
	const url = lookRenderer.domElement.toDataURL( 'image/jpeg', 0.85 );
	return { image: url.slice( url.indexOf( ',' ) + 1 ), mimeType: 'image/jpeg', width: w, height: h };

}

editorReady().then( ( editor ) => {

	window.cmcpAgent = {

		scene: () => summary( editor ),

		// Run agent code with `editor`, `THREE`, `cmd` (the editor's undoable commands:
		// cmd.AddObjectCommand, cmd.SetPositionCommand, …) and `print`.
		async exec( code, { withLook = true, maxSize } = {} ) {

			const printed = [];
			const print = ( ...a ) => printed.push( a.map( ( v ) => typeof v === 'string' ? v : JSON.stringify( v ) ).join( ' ' ) );
			const result = await new AsyncFunction( 'editor', 'THREE', 'cmd', 'print', code )( editor, THREE, Commands, print );
			if ( result !== undefined ) print( result );
			editor.signals.sceneGraphChanged.dispatch();
			return { ok: true, printed: printed.join( '\n' ), scene: summary( editor ), ...( withLook ? look( editor, maxSize ) : {} ) };

		},

		look: ( maxSize ) => ( { ok: true, scene: summary( editor ), ...look( editor, maxSize ) } ),

		select( names ) {

			const found = [], missing = [];
			for ( const n of names ) {

				const o = editor.scene.getObjectByName( n );
				if ( o ) found.push( o ); else missing.push( n );

			}

			if ( found.length ) { editor.select( found[ 0 ] ); editor.focus( found[ 0 ] ); }
			return { ok: true, selected: found.map( ( o ) => o.name ), missing, scene: summary( editor ), ...look( editor ) };

		},

		save: () => editor.toJSON(),

		async load( json ) {

			editor.clear();
			await editor.fromJSON( typeof json === 'string' ? JSON.parse( json ) : json );
			return { ok: true, scene: summary( editor ) };

		},

	};

} );
