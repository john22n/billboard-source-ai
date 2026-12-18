'use client'

import { useEffect, useRef, useState, useCallback } from 'react'
import Script from 'next/script'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { publicConfig } from '@/lib/public-config'

interface GoogleMapPanelProps {
  initialLocation?: string
  exclusiveView?: boolean
}

declare global {
  interface Window {
    google: any
  }
}

export function GoogleMapPanel({
  initialLocation,
  exclusiveView = false,
}: GoogleMapPanelProps) {
  const googleMapsApiKey = publicConfig.googleMaps.apiKey
  const mapRef = useRef<HTMLDivElement>(null)
  const streetViewRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const mapInstanceRef = useRef<any>(null)
  const markerRef = useRef<any>(null)
  const streetViewPanoramaRef = useRef<any>(null)
  const initCalledRef = useRef(false)
  const [scriptReady, setScriptReady] = useState(false)

  const [isLoaded, setIsLoaded] = useState(false)
  const [showStreetView, setShowStreetView] = useState(false)
  const [streetViewAvailable, setStreetViewAvailable] = useState(false)
  const [currentAddress, setCurrentAddress] = useState(initialLocation || '')
  const [searchQuery, setSearchQuery] = useState(initialLocation || '')
  const [isSearching, setIsSearching] = useState(false)

  const handleSearch = useCallback(() => {
    if (!searchQuery.trim() || !window.google?.maps || !isLoaded) return

    setIsSearching(true)
    const geocoder = new window.google.maps.Geocoder()
    geocoder.geocode({ address: searchQuery }, (results: any, status: any) => {
      setIsSearching(false)
      if (status === 'OK' && results?.[0]?.geometry?.location) {
        const location = results[0].geometry.location
        const address = results[0].formatted_address

        if (mapInstanceRef.current) {
          if (markerRef.current) {
            markerRef.current.position = location
          } else {
            markerRef.current =
              new window.google.maps.marker.AdvancedMarkerElement({
                map: mapInstanceRef.current,
                position: location,
              })
          }
          mapInstanceRef.current.setCenter(location)
          mapInstanceRef.current.setZoom(13)
        }

        setCurrentAddress(address)

        const streetViewService = new window.google.maps.StreetViewService()
        streetViewService.getPanorama(
          { location, radius: 50 },
          (data: any, svStatus: any) => {
            const available =
              svStatus === window.google.maps.StreetViewStatus.OK
            setStreetViewAvailable(available)

            if (available && streetViewPanoramaRef.current) {
              streetViewPanoramaRef.current.setPosition(location)
              streetViewPanoramaRef.current.setPov({ heading: 0, pitch: 0 })
            }
          },
        )
      }
    })
  }, [searchQuery, isLoaded])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter') {
        handleSearch()
      }
    },
    [handleSearch],
  )

  const updateMarkerAndStreetView = useCallback(
    (location: any, address?: string) => {
      if (!mapInstanceRef.current || !window.google?.maps) return

      if (markerRef.current) {
        markerRef.current.position = location
      } else {
        markerRef.current = new window.google.maps.marker.AdvancedMarkerElement(
          {
            map: mapInstanceRef.current,
            position: location,
          },
        )
      }

      mapInstanceRef.current.setCenter(location)
      mapInstanceRef.current.setZoom(13)

      if (address) {
        setCurrentAddress(address)
      }

      const streetViewService = new window.google.maps.StreetViewService()
      streetViewService.getPanorama(
        { location, radius: 50 },
        (data: any, status: any) => {
          const available = status === window.google.maps.StreetViewStatus.OK
          setStreetViewAvailable(available)

          if (available && streetViewPanoramaRef.current) {
            streetViewPanoramaRef.current.setPosition(location)
            streetViewPanoramaRef.current.setPov({
              heading: 0,
              pitch: 0,
            })
          }
        },
      )
    },
    [],
  )

  const initializeMap = useCallback(() => {
    const mapElement = mapRef.current
    if (
      !(mapElement instanceof HTMLElement) ||
      !mapElement.isConnected ||
      !window.google?.maps?.Map ||
      initCalledRef.current
    )
      return
    initCalledRef.current = true

    const defaultCenter = { lat: 39.8283, lng: -98.5795 }
    const defaultZoom = 4

    const map = new window.google.maps.Map(mapElement, {
      center: defaultCenter,
      zoom: defaultZoom,
      mapId: 'billboard-source-map',
      gestureHandling: 'greedy',
      streetViewControl: false,
      mapTypeControl: true,
    })
    mapInstanceRef.current = map

    if (streetViewRef.current) {
      streetViewPanoramaRef.current = new window.google.maps.StreetViewPanorama(
        streetViewRef.current,
        {
          pov: { heading: 0, pitch: 0 },
          zoom: 1,
          addressControl: true,
          linksControl: true,
          panControl: true,
          enableCloseButton: false,
        },
      )
    }

    map.addListener('click', (event: any) => {
      if (event.latLng) {
        const geocoder = new window.google.maps.Geocoder()
        geocoder.geocode(
          { location: event.latLng },
          (results: any, status: any) => {
            if (status === 'OK' && results?.[0]) {
              updateMarkerAndStreetView(
                event.latLng!,
                results[0].formatted_address,
              )
            } else {
              updateMarkerAndStreetView(event.latLng!)
            }
          },
        )
      }
    })

    if (initialLocation) {
      const geocoder = new window.google.maps.Geocoder()
      geocoder.geocode(
        { address: initialLocation },
        (results: any, status: any) => {
          if (status === 'OK' && results?.[0]?.geometry?.location) {
            updateMarkerAndStreetView(
              results[0].geometry.location,
              results[0].formatted_address,
            )
          }
        },
      )
    }

    setIsLoaded(true)
  }, [initialLocation, updateMarkerAndStreetView])

  useEffect(() => {
    if (scriptReady && window.google?.maps?.Map) {
      initializeMap()
    }
  }, [scriptReady, initializeMap])

  useEffect(() => {
    if (window.google?.maps?.Map) {
      setScriptReady(true)
    }
  }, [])

  useEffect(() => {
    return () => {
      if (window.google?.maps?.event) {
        if (mapInstanceRef.current) {
          window.google.maps.event.clearInstanceListeners(
            mapInstanceRef.current,
          )
        }
        if (streetViewPanoramaRef.current) {
          window.google.maps.event.clearInstanceListeners(
            streetViewPanoramaRef.current,
          )
        }
      }
      if (markerRef.current) {
        markerRef.current.map = null
      }
      mapInstanceRef.current = null
      markerRef.current = null
      streetViewPanoramaRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!isLoaded || !initialLocation || !window.google?.maps) return

    setSearchQuery(initialLocation)
    const geocoder = new window.google.maps.Geocoder()
    geocoder.geocode(
      { address: initialLocation },
      (results: any, status: any) => {
        if (status === 'OK' && results?.[0]?.geometry?.location) {
          updateMarkerAndStreetView(
            results[0].geometry.location,
            results[0].formatted_address,
          )
        }
      },
    )
  }, [initialLocation, isLoaded, updateMarkerAndStreetView])

  useEffect(() => {
    if (
      showStreetView &&
      streetViewPanoramaRef.current &&
      window.google?.maps
    ) {
      window.google.maps.event.trigger(streetViewPanoramaRef.current, 'resize')
    }
    if (mapInstanceRef.current && window.google?.maps) {
      window.google.maps.event.trigger(mapInstanceRef.current, 'resize')
    }
  }, [showStreetView])

  return (
    <div className="h-full w-full flex flex-col gap-3">
      <div className="flex gap-2 items-center">
        <Input
          ref={searchInputRef}
          type="text"
          aria-label="Search for a location"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Search for a location..."
          className="flex-1"
        />
        <Button
          onClick={handleSearch}
          disabled={isSearching || !isLoaded}
          size="sm"
          className="whitespace-nowrap"
        >
          {isSearching ? 'Searching...' : 'Search'}
        </Button>
        <Button
          onClick={() => setShowStreetView(!showStreetView)}
          disabled={!streetViewAvailable}
          variant={showStreetView ? 'default' : 'outline'}
          size="sm"
          className="whitespace-nowrap"
        >
          {showStreetView
            ? exclusiveView
              ? 'Map'
              : 'Hide Street View'
            : 'Street View'}
        </Button>
      </div>

      {currentAddress && (
        <div className="px-3 py-1.5 bg-slate-100 rounded text-xs text-slate-600 truncate">
          📍 {currentAddress}
        </div>
      )}

      <div className="flex-1 flex gap-3 min-h-0">
        <div
          className={`h-full transition-all duration-300 ${
            showStreetView ? (exclusiveView ? 'hidden' : 'w-1/2') : 'w-full'
          }`}
        >
          <div
            ref={mapRef}
            className="w-full h-full rounded-lg border border-slate-200"
            style={{ minHeight: '300px' }}
          />
        </div>

        <div
          className={`h-full transition-all duration-300 ${
            showStreetView
              ? exclusiveView
                ? 'block w-full'
                : 'block w-1/2'
              : 'hidden'
          }`}
        >
          <div
            ref={streetViewRef}
            className="w-full h-full rounded-lg border border-slate-200"
            style={{ minHeight: '300px' }}
          />
        </div>
      </div>

      <p className="text-xs text-slate-500 text-center">
        Click on the map to pin a location, or use the search bar above
      </p>

      {googleMapsApiKey && (
        <Script
          id="google-maps-javascript-api"
          src={`https://maps.googleapis.com/maps/api/js?key=${googleMapsApiKey}&libraries=marker&v=weekly`}
          strategy="lazyOnload"
          async
          onReady={() => setScriptReady(true)}
        />
      )}
    </div>
  )
}
